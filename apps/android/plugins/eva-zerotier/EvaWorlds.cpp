#include <cstring>
#include "EvaWorlds.hpp"
#include "Node.hpp"
#include "World.hpp"
#include "ZeroTierSockets.h"

namespace EvaWorlds {
using namespace ZeroTier;

namespace {
using WorldBuffer = Buffer<ZT_WORLD_MAX_SERIALIZED_LENGTH>;

struct MoonEntry {
    Bytes bytes;
    uint64_t id;
    uint64_t seed;
};

// The service lives in a single-use process. These values are populated before
// starting the node, then remain immutable for its entire lifetime.
Bytes expectedPlanet;
std::vector<MoonEntry> expectedMoons;

bool matches(const World& world, const Bytes& bytes) {
    WorldBuffer canonical;
    world.serialize(canonical);
    return canonical.size() == bytes.size() &&
           !std::memcmp(canonical.data(), bytes.data(), bytes.size());
}

bool parse(const Bytes& bytes, bool moon, World& world) {
    if (bytes.empty() || bytes.size() > ZTS_STORE_DATA_LEN) return false;
    const auto type = moon ? World::TYPE_MOON : World::TYPE_PLANET;
    if (bytes.front() != type) return false;
    const WorldBuffer input(bytes.data(), static_cast<unsigned>(bytes.size()));
    if (world.deserialize(input) != bytes.size() || world.type() != type ||
        !world.id() || !world.timestamp() || world.roots().empty() || !matches(world, bytes)) return false;

    // A standalone import has no prior trusted signer. Support the standard
    // genmoon self-signed format, never infer trust in a separate rotation key.
    WorldBuffer signedData;
    world.serialize(signedData, true);
    if (!C25519::verify(world.updatesMustBeSignedBy(), signedData.data(),
                        signedData.size(), world.signature())) return false;
    for (const auto& root : world.roots()) {
        if (root.identity.hasPrivate() || !root.identity.locallyValidate() ||
            root.stableEndpoints.empty()) return false;
        for (const auto& other : world.roots()) {
            if (&root != &other && root.identity.address() == other.identity.address()) return false;
        }
        for (const auto& endpoint : root.stableEndpoints) {
            if (!endpoint.port() || endpoint.ipScope() <= InetAddress::IP_SCOPE_LOOPBACK) return false;
        }
    }
    return true;
}
}

bool validate(const Bytes& bytes, bool moon) noexcept {
    try {
        World world;
        return parse(bytes, moon, world);
    } catch (...) { return false; }
}

uint64_t worldId(const Bytes& bytes, bool moon) noexcept {
    try {
        World world;
        return parse(bytes, moon, world) ? world.id() : 0;
    } catch (...) { return 0; }
}

bool configure(const char* directory, const Bytes& planet, const std::vector<Bytes>& moons) noexcept {
    try {
        World p;
        if (!directory || *directory != '/' || moons.size() > MAX_MOONS ||
            (!planet.empty() && !parse(planet, false, p))) return false;
        std::vector<MoonEntry> parsedMoons;
        parsedMoons.reserve(moons.size());
        for (const auto& bytes : moons) {
            World m;
            if (!parse(bytes, true, m)) return false;
            const uint64_t id = m.id();
            for (const auto& existing : parsedMoons) {
                if (existing.id == id) return false;
            }
            parsedMoons.push_back(MoonEntry{bytes, id, m.roots().front().identity.address().toInt()});
        }
        expectedPlanet = planet;
        expectedMoons = std::move(parsedMoons);
        // A private planet does not opt in to the public fallback relay.
        return zts_init_from_storage(directory) == ZTS_ERR_OK &&
               (planet.empty() || zts_init_set_roots(planet.data(), planet.size()) == ZTS_ERR_OK) &&
               zts_init_allow_roots_cache(0) == ZTS_ERR_OK &&
               zts_init_allow_net_cache(0) == ZTS_ERR_OK &&
               zts_init_allow_peer_cache(0) == ZTS_ERR_OK &&
               zts_init_allow_port_mapping(0) == ZTS_ERR_OK &&
               zts_init_allow_tcp_relay(planet.empty() ? 1 : 0) == ZTS_ERR_OK &&
               zts_init_force_tcp_relay(0) == ZTS_ERR_OK;
    } catch (...) { return false; }
}

int readMoon(uint64_t id, void* out, unsigned maxlen) {
    for (const auto& entry : expectedMoons) {
        if (entry.id == id) {
            if (entry.bytes.empty() || entry.bytes.size() > maxlen) return -1;
            std::memcpy(out, entry.bytes.data(), entry.bytes.size());
            return static_cast<int>(entry.bytes.size());
        }
    }
    return -1;
}

bool loadAndCheck(Node& node) {
    // Before any I/O, prove the node accepted exactly the requested worlds.
    // Without the stateGet adapter, orbit() would only enqueue a seed query.
    const auto planet = node.planet();
    if (expectedPlanet.empty()) {
        if (planet.type() != World::TYPE_PLANET || planet.id() != ZT_WORLD_ID_EARTH ||
            planet.roots().empty()) return false;
    } else if (!matches(planet, expectedPlanet)) return false;
    if (expectedMoons.empty()) return node.moons().empty();
    for (const auto& entry : expectedMoons) {
        if (node.orbit(nullptr, entry.id, entry.seed) != ZT_RESULT_OK) return false;
    }
    const auto loaded = node.moons();
    if (loaded.size() != expectedMoons.size()) return false;
    for (const auto& entry : expectedMoons) {
        bool found = false;
        for (const auto& world : loaded) {
            if (world.id() == entry.id && matches(world, entry.bytes)) {
                found = true;
                break;
            }
        }
        if (!found) return false;
    }
    return true;
}
}
