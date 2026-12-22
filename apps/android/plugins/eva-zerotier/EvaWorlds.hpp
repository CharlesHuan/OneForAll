#pragma once
#include <cstddef>
#include <cstdint>
#include <vector>

namespace ZeroTier { class Node; }

namespace EvaWorlds {
using Bytes = std::vector<unsigned char>;
constexpr std::size_t MAX_MOONS = 4;

// validate() and worldId() are also used from the main process, without initializing libzt.
bool validate(const Bytes& bytes, bool moon) noexcept;
uint64_t worldId(const Bytes& bytes, bool moon) noexcept;
bool configure(const char* directory, const Bytes& planet, const std::vector<Bytes>& moons) noexcept;

// Called from the SDK's stateGet and immediately after Node construction.
int readMoon(uint64_t id, void* out, unsigned maxlen);
bool loadAndCheck(ZeroTier::Node& node);
void ready(bool ok);
}
