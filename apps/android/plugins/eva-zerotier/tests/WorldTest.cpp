#include <cstdio>
#include <cstring>
#include <cstdlib>
#include <fstream>
#include <iterator>
#include <vector>
#include <unistd.h>
#include "EvaWorlds.hpp"
#include "World.hpp"
#include "ZeroTierSockets.h"

using namespace ZeroTier;
using EvaWorlds::Bytes;
namespace {
const char* mode;
void check(bool ok, const char* description) {
    if (!ok) {
        std::fprintf(stderr, "FAIL: %s\n", description);
        _exit(1);
    }
}
Bytes sample(bool moon, bool withEndpoint = true, const char* endpoint = nullptr) {
    World::Root root;
    root.identity.generate();
    if (withEndpoint) {
        root.stableEndpoints.emplace_back(endpoint ? endpoint : (moon ? "203.0.113.41/9993" : "198.51.100.29/9993"));
    }
    const auto keys = C25519::generate();
    const auto world = World::make(moon ? World::TYPE_MOON : World::TYPE_PLANET,
                                   root.identity.address().toInt(), 1735689600000ULL,
                                   keys.pub, {root}, keys);
    Buffer<ZT_WORLD_MAX_SERIALIZED_LENGTH> out;
    world.serialize(out); // Public portion only. All test keys stay in RAM.
    const auto* first = reinterpret_cast<const unsigned char*>(out.data());
    return {first, first + out.size()};
}
void writeFile(const char* path, const Bytes& bytes) {
    std::ofstream file(path, std::ios::binary);
    file.write(reinterpret_cast<const char*>(bytes.data()), bytes.size());
    check(file.good(), "write test file");
}
Bytes readFile(const char* path) {
    std::ifstream file(path, std::ios::binary);
    check(file.good(), "read test file");
    return Bytes(std::istreambuf_iterator<char>(file), {});
}
void createAndTest() {
    const auto planet = sample(false), moon = sample(true), moon2 = sample(true, true, "203.0.113.42/9993");
    check(EvaWorlds::validate(planet, false), "valid planet");
    check(EvaWorlds::validate(moon, true), "valid moon");
    check(EvaWorlds::validate(moon2, true), "valid moon2");
    check(EvaWorlds::worldId(moon, true) != 0 && EvaWorlds::worldId(moon2, true) != 0 &&
          EvaWorlds::worldId(moon, true) != EvaWorlds::worldId(moon2, true), "distinct moon ids");
    check(!EvaWorlds::validate(planet, true), "planet presented as moon");
    check(!EvaWorlds::validate(moon, false), "moon presented as planet");
    check(!EvaWorlds::validate({}, false), "empty");
    check(!EvaWorlds::validate(Bytes(4097, 1), false), "oversized");
    check(!EvaWorlds::validate(sample(true, false), true), "no stable endpoint");
    auto bad = moon;
    bad.at(81) ^= 1; // first byte of the signature
    check(!EvaWorlds::validate(bad, true), "changed signature");
    writeFile("invalid.moon", bad);
    bad = planet;
    bad.push_back(0);
    check(!EvaWorlds::validate(bad, false), "trailing data");
    bad = planet;
    bad.at(178 + 5 + 1 + 64) = 64;
    bad.insert(bad.begin() + 178 + 5 + 1 + 64 + 1, 64, 0);
    check(!EvaWorlds::validate(bad, false), "private identity payload");
    bad = moon;
    bad.at(bad.size() - 4) ^= 1;
    check(!EvaWorlds::validate(bad, true), "changed endpoint");
    for (size_t n = 0; n < moon.size(); ++n) {
        check(!EvaWorlds::validate(Bytes(moon.begin(), moon.begin()+n), true), "truncation");
    }
    writeFile("clean.planet", planet);
    writeFile("clean.moon", moon);
    writeFile("clean2.moon", moon2);
    writeFile("roots", planet); // poisoned stale SDK cache: default must ignore it
    std::printf("PASS valid and invalid worlds, all %zu short prefixes rejected\n", moon.size());
}
}

// Test-only hook. Exit before libzt can bind or perform network I/O.
void EvaWorlds::ready(bool ok) {
    check(ok, "read back node.planet() and node.moons()");
    std::printf("PASS %s (loaded by SDK before bind)\n", mode);
    std::fflush(stdout);
    _exit(0);
}

int main(int argc, char** argv) {
    if (argc != 2) return 2;
    mode = argv[1];
    if (!std::strcmp(mode, "create")) {
        createAndTest();
        return 0;
    }
    bool both = !std::strcmp(mode, "both");
    bool multi = !std::strcmp(mode, "multi-moon");
    bool planet = both || !std::strcmp(mode, "planet");
    bool moon = both || multi || !std::strcmp(mode, "moon");
    check(planet || moon || !std::strcmp(mode, "default") || !std::strcmp(mode, "restore"), "mode");
    char directory[1024];
    check(getcwd(directory, sizeof(directory)) != nullptr, "cwd");
    std::vector<Bytes> moons;
    if (moon) moons.push_back(readFile("clean.moon"));
    if (multi) moons.push_back(readFile("clean2.moon"));
    check(EvaWorlds::configure(directory, planet ? readFile("clean.planet") : Bytes{}, moons), "configure");
    check(zts_node_start() == ZTS_ERR_OK, "start");
    sleep(25);
    check(false, "timeout");
}
