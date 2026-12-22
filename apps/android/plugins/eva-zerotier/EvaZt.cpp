#include <jni.h>
#include <arpa/inet.h>
#include <cstring>
#include "EvaWorlds.hpp"

#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <cstdio>
#include <thread>
#include <vector>
#include <ZeroTierSockets.h>

namespace {
using Clock = std::chrono::steady_clock;
using namespace std::chrono_literals;

// This service owns a single libzt instance for the lifetime of its private process.
enum class Phase { Off, Starting, Joined, Failed };
std::atomic<Phase> phase{Phase::Off};
uint64_t networkId;
std::atomic<unsigned> streams{0};
constexpr unsigned maxStreams = 48;

struct Endpoint {
    const char* ip;
    unsigned short port;
};
std::atomic<bool> worldsLoaded{false};

bool readBytes(JNIEnv* env, jbyteArray file, EvaWorlds::Bytes& out) {
    const auto size = env->GetArrayLength(file);
    if (size < 1 || size > ZTS_STORE_DATA_LEN) return false;
    out.resize(size);
    env->GetByteArrayRegion(file, 0, size, reinterpret_cast<jbyte*>(out.data()));
    return !env->ExceptionCheck();
}

bool readMoons(JNIEnv* env, jobjectArray satellites, std::vector<EvaWorlds::Bytes>& out) {
    if (!satellites) return true;
    const auto count = env->GetArrayLength(satellites);
    if (count < 0 || static_cast<std::size_t>(count) > EvaWorlds::MAX_MOONS) return false;
    out.reserve(static_cast<std::size_t>(count));
    for (jsize i = 0; i < count; ++i) {
        auto* elem = static_cast<jbyteArray>(env->GetObjectArrayElement(satellites, i));
        if (env->ExceptionCheck() || !elem) {
            if (elem) env->DeleteLocalRef(elem);
            return false;
        }
        EvaWorlds::Bytes bytes;
        const bool ok = readBytes(env, elem, bytes);
        env->DeleteLocalRef(elem);
        if (!ok) return false;
        out.push_back(std::move(bytes));
    }
    return true;
}

bool validId(uint64_t id) {
    // The SDK also returns negative error codes cast to uint64_t during startup.
    return id > 0 && id <= 0xffffffffffULL;
}

void joinWhenReady() {
    // zts_node_start is asynchronous. Joining before libzt constructs its Node
    // can dereference a null pointer. Retry transient join failures until deadline.
    const auto deadline = Clock::now() + 30s;
    try {
        while (Clock::now() < deadline) {
            if (phase.load() == Phase::Failed) return;
            if (worldsLoaded.load() && validId(zts_node_get_id())) {
                if (zts_net_join(networkId) == ZTS_ERR_OK) {
                    phase = Phase::Joined;
                    return;
                }
                std::this_thread::sleep_for(200ms);
                continue;
            }
            std::this_thread::sleep_for(50ms);
        }
    } catch (...) {}
    phase = Phase::Failed;
}

const char* nodeStatus(char (&id)[11], char (&address)[ZTS_IP_MAX_STR_LEN]) {
    switch (phase.load()) {
        case Phase::Off: return "off";
        case Phase::Starting: return "starting";
        case Phase::Failed: return "error";
        case Phase::Joined: break;
    }
    const auto current = zts_node_get_id();
    if (!validId(current)) return "error";
    std::snprintf(id, sizeof(id), "%010llx", static_cast<unsigned long long>(current));
    if (zts_node_is_online() != 1) return "connecting";
    switch (zts_net_get_status(networkId)) {
        case ZTS_ERR_NO_RESULT:
        case ZTS_NETWORK_STATUS_REQUESTING_CONFIGURATION: return "authorizing";
        case ZTS_NETWORK_STATUS_ACCESS_DENIED: return "denied";
        case ZTS_NETWORK_STATUS_OK:
            if (zts_net_transport_is_ready(networkId) == 1 &&
                zts_addr_get_str(networkId, ZTS_AF_INET, address, sizeof(address)) == ZTS_ERR_OK &&
                address[0]) return "online";
            return "connecting";
        default: return "error";
    }
}

// lwIP on Android sets the calling thread's errno. libzt's additional zts_errno
// is global and can be changed by a different stream between calls.
bool dial(int fd, const Endpoint& endpoint, int timeoutMs) {
    zts_sockaddr_storage storage{};
    auto* addr = reinterpret_cast<zts_sockaddr*>(&storage);
    zts_socklen_t length = sizeof(storage);
    if (zts_util_ipstr_to_saddr(endpoint.ip, endpoint.port, addr, &length) != ZTS_ERR_OK ||
        zts_set_blocking(fd, 0) != 0 || zts_get_blocking(fd) != 0) return false;
    zts_set_no_delay(fd, 1);
    const int rc = zts_bsd_connect(fd, addr, length);
    if (rc == 0) return true;
    if (rc != ZTS_ERR_SOCKET || errno != EINPROGRESS) return false;
    zts_pollfd pending{fd, ZTS_POLLOUT, 0};
    return zts_bsd_poll(&pending, 1, timeoutMs) == 1 &&
           (pending.revents & ZTS_POLLOUT) && !(pending.revents & (ZTS_POLLERR | ZTS_POLLNVAL)) &&
           zts_get_last_socket_error(fd) == 0 && zts_bsd_getpeername(fd, addr, &length) == 0;
}

struct Buffer {
    char bytes[32768];
    size_t from = 0, end = 0;
    bool empty() const { return from == end; }
};

// One owner per lwIP descriptor (LWIP_NETCONN_FULLDUPLEX is disabled). Each
// direction has one bounded chunk and tracks EOF independently so remote FIN
// (ZTS_POLLHUP) never discards unread lwIP bytes or unsent downlink buffers.
void relay(int local, int remote) {
    Buffer up, down;
    bool localEof = false;
    bool remoteEof = false;
    bool remoteShutWr = false;
    bool localShutWr = false;
    auto active = Clock::now();

    for (;;) {
        if (localEof && up.empty() && !remoteShutWr) {
            zts_bsd_shutdown(remote, ZTS_SHUT_WR);
            remoteShutWr = true;
        }
        if (remoteEof && down.empty() && !localShutWr) {
            ::shutdown(local, SHUT_WR);
            localShutWr = true;
        }
        if (localEof && up.empty() && remoteEof && down.empty()) break;

        pollfd app{local, 0, 0};
        if (!localEof && up.empty()) app.events |= POLLIN;
        if (!down.empty()) app.events |= POLLOUT;

        // If lwIP has no events to watch (e.g. remoteEof with downlink bytes still draining),
        // wait directly on the local AF_UNIX descriptor instead of sleeping in zts_bsd_poll.
        const bool needNet = (!remoteEof && down.empty()) || !up.empty();
        const int appWait = needNet ? 0 : 10;
        if (::poll(&app, 1, appWait) < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (app.revents & (POLLERR | POLLNVAL)) break;

        // Always drain POLLIN before interpreting POLLHUP as EOF.
        if (!localEof && up.empty() && (app.revents & (POLLIN | POLLHUP))) {
            const ssize_t n = ::recv(local, up.bytes, sizeof(up.bytes), MSG_DONTWAIT);
            if (n > 0) {
                up.from = 0;
                up.end = static_cast<size_t>(n);
            } else if (n == 0) {
                localEof = true;
            } else if (errno != EAGAIN && errno != EINTR) {
                break;
            } else if (app.revents & POLLHUP) {
                localEof = true;
            }
        }
        if (!down.empty() && (app.revents & POLLOUT)) {
            const ssize_t n = ::send(local, down.bytes + down.from, down.end - down.from, MSG_DONTWAIT | MSG_NOSIGNAL);
            if (n > 0) {
                down.from += static_cast<size_t>(n);
            } else if (n == 0 || (errno != EAGAIN && errno != EINTR)) {
                break;
            }
        }
        // On AF_UNIX socketpair, POLLHUP means the app closed the socket completely (both directions).
        // Once any remaining uplink bytes are drained, exit immediately so we do not hold a stream slot.
        if ((app.revents & POLLHUP) && localEof && up.empty()) break;

        if (localEof && up.empty() && !remoteShutWr) {
            zts_bsd_shutdown(remote, ZTS_SHUT_WR);
            remoteShutWr = true;
        }
        if (remoteEof && down.empty() && !localShutWr) {
            ::shutdown(local, SHUT_WR);
            localShutWr = true;
        }
        if (localEof && up.empty() && remoteEof && down.empty()) break;

        const bool madeLocalProgress = (app.revents & (POLLIN | POLLOUT)) != 0;
        if (madeLocalProgress) active = Clock::now();

        zts_pollfd net{remote, 0, 0};
        if (!remoteEof && down.empty()) net.events |= ZTS_POLLIN;
        if (!up.empty()) net.events |= ZTS_POLLOUT;
        if (net.events != 0) {
            const int wait = madeLocalProgress ? 0
                : (!down.empty() ? 5 : (Clock::now() - active < 1s ? 12 : 100));
            const int nrc = zts_bsd_poll(&net, 1, wait);
            if (nrc < 0) {
                if (errno == EINTR) continue;
                break;
            }
            if (net.revents & ZTS_POLLNVAL) break;
            if (net.revents & ZTS_POLLERR) {
                // Still try to drain any unread bytes or finish flushing buffered downlink bytes.
                if (!remoteEof && down.empty()) {
                    const ssize_t n = zts_bsd_recv(remote, down.bytes, sizeof(down.bytes), ZTS_MSG_DONTWAIT);
                    if (n > 0) {
                        down.from = 0;
                        down.end = static_cast<size_t>(n);
                    }
                }
                remoteEof = true;
                if (down.empty()) break;
            } else {
                // Always drain ZTS_POLLIN before treating ZTS_POLLHUP as EOF!
                if (!remoteEof && down.empty() && (net.revents & (ZTS_POLLIN | ZTS_POLLHUP))) {
                    const ssize_t n = zts_bsd_recv(remote, down.bytes, sizeof(down.bytes), ZTS_MSG_DONTWAIT);
                    if (n > 0) {
                        down.from = 0;
                        down.end = static_cast<size_t>(n);
                    } else if (n == 0) {
                        remoteEof = true;
                    } else if (errno != EAGAIN && errno != EINTR) {
                        remoteEof = true;
                        if (down.empty()) break;
                    } else if (net.revents & ZTS_POLLHUP) {
                        remoteEof = true;
                    }
                }
                if (!up.empty() && (net.revents & ZTS_POLLOUT)) {
                    const ssize_t n = zts_bsd_send(remote, up.bytes + up.from, up.end - up.from, ZTS_MSG_DONTWAIT);
                    if (n > 0) {
                        up.from += static_cast<size_t>(n);
                    } else if (n == 0 || (errno != EAGAIN && errno != EINTR)) {
                        up.from = up.end;
                        localEof = true;
                        remoteShutWr = true;
                        if (down.empty() && remoteEof) break;
                    }
                }
            }
            if (net.revents & (ZTS_POLLIN | ZTS_POLLOUT)) active = Clock::now();
        }

        // Flush newly received downlink data immediately without waiting for another loop tick.
        if (!down.empty()) {
            const ssize_t n = ::send(local, down.bytes + down.from, down.end - down.from, MSG_DONTWAIT | MSG_NOSIGNAL);
            if (n > 0) {
                down.from += static_cast<size_t>(n);
                active = Clock::now();
            } else if (n == 0 || (errno != EAGAIN && errno != EINTR)) {
                break;
            }
        }
    }
    ::close(local);
    zts_bsd_close(remote);
    --streams;
}
} // namespace

void EvaWorlds::ready(bool ok) {
    if (ok) worldsLoaded = true;
    else phase = Phase::Failed;
}

extern "C" JNIEXPORT jboolean JNICALL
Java_app_eva_remote_clean_EvaZt_validate(JNIEnv* env, jobject, jbyteArray file, jboolean moon) {
    try {
        EvaWorlds::Bytes bytes;
        return file && readBytes(env, file, bytes) && EvaWorlds::validate(bytes, moon);
    } catch (...) { return JNI_FALSE; }
}

extern "C" JNIEXPORT jlong JNICALL
Java_app_eva_remote_clean_EvaZt_worldId(JNIEnv* env, jobject, jbyteArray file, jboolean moon) {
    try {
        EvaWorlds::Bytes bytes;
        if (!file || !readBytes(env, file, bytes)) return 0;
        return static_cast<jlong>(EvaWorlds::worldId(bytes, moon));
    } catch (...) { return 0; }
}

extern "C" JNIEXPORT jboolean JNICALL
Java_app_eva_remote_clean_EvaZt_start(
    JNIEnv* env, jobject, jstring directory, jbyteArray roots, jobjectArray satellites, jlong network) {
    if (!directory || !network) return JNI_FALSE;
    Phase expected = Phase::Off;
    if (!phase.compare_exchange_strong(expected, Phase::Starting)) return JNI_FALSE;
    networkId = static_cast<uint64_t>(network);
    try {
        EvaWorlds::Bytes planet;
        std::vector<EvaWorlds::Bytes> moons;
        if ((!roots || readBytes(env, roots, planet)) && readMoons(env, satellites, moons)) {
            const char* path = env->GetStringUTFChars(directory, nullptr);
            if (path) {
                const bool configured = EvaWorlds::configure(path, planet, moons);
                env->ReleaseStringUTFChars(directory, path);
                if (configured && zts_node_start() == ZTS_ERR_OK) {
                    std::thread(joinWhenReady).detach();
                    return JNI_TRUE;
                }
            }
        }
    } catch (...) {}
    phase = Phase::Failed;
    return JNI_FALSE;
}

extern "C" JNIEXPORT jstring JNICALL
Java_app_eva_remote_clean_EvaZt_status(JNIEnv* env, jobject) {
    char id[11]{}, address[ZTS_IP_MAX_STR_LEN]{}, result[80];
    try {
        const char* state = nodeStatus(id, address);
        std::snprintf(result, sizeof(result), "%s|%s|%s", state, id, address);
        return env->NewStringUTF(result);
    } catch (...) {
        return env->NewStringUTF("error||");
    }
}

extern "C" JNIEXPORT jint JNICALL
Java_app_eva_remote_clean_EvaZt_connect(JNIEnv* env, jobject, jstring host, jint port, jint timeoutMs) {
    // The same-UID service checks the active Remote endpoint allowlist. Only
    // accept canonical IPv4 literals here, without DNS or system fallback.
    if (!host || port < 1 || port > 65535 || timeoutMs <= 0 || phase.load() != Phase::Joined) return -1;
    char ip[INET_ADDRSTRLEN]{};
    in_addr addr{};
    const char* raw = env->GetStringUTFChars(host, nullptr);
    if (!raw) return -1;
    const bool valid = inet_pton(AF_INET, raw, &addr) == 1 &&
        inet_ntop(AF_INET, &addr, ip, sizeof(ip)) && std::strcmp(raw, ip) == 0 &&
        ntohl(addr.s_addr) >= 0x01000000U && ntohl(addr.s_addr) < 0xe0000000U &&
        (ntohl(addr.s_addr) >> 24) != 127;
    env->ReleaseStringUTFChars(host, raw);
    if (!valid) return -1;
    Endpoint target{ip, static_cast<unsigned short>(port)};
    if (streams.fetch_add(1) >= maxStreams) {
        --streams;
        return -1;
    }
    int remote = -1, local[2] = {-1, -1};
    try {
        if (zts_node_is_online() == 1 && zts_net_get_status(networkId) == ZTS_NETWORK_STATUS_OK &&
            zts_net_transport_is_ready(networkId) == 1) {
            remote = zts_bsd_socket(ZTS_AF_INET, ZTS_SOCK_STREAM, 0);
            if (remote >= 0 && dial(remote, target, timeoutMs > 30000 ? 30000 : timeoutMs) &&
                ::socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, local) == 0) {
                std::thread(relay, local[1], remote).detach();
                return local[0]; // Caller adopts this descriptor. No TCP listener.
            }
        }
    } catch (...) {}
    if (local[0] >= 0) ::close(local[0]);
    if (local[1] >= 0) ::close(local[1]);
    if (remote >= 0) {
        zts_set_linger(remote, 1, 0);
        zts_bsd_close(remote);
    }
    --streams;
    return -1;
}
