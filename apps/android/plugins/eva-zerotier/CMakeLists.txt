cmake_minimum_required(VERSION 3.22)
project(eva_zt LANGUAGES C CXX)
if(NOT ANDROID OR NOT EXISTS "${LIBZT}/include/ZeroTierSockets.h")
  message(FATAL_ERROR "Use build.ps1 with the pinned libzt checkout")
endif()

# Avoid embedding the local build directory via SDK assertions or __FILE__.
get_filename_component(project_root "${CMAKE_CURRENT_SOURCE_DIR}/../../../.." ABSOLUTE)
add_compile_options("-ffile-prefix-map=${project_root}=." -UZTS_ENABLE_JAVA)
set(ZTS_NDK_ONLY ON CACHE BOOL "" FORCE)
add_subdirectory("${LIBZT}" core EXCLUDE_FROM_ALL)

# libzt has no public API to feed a serialized moon to Topology::addMoon.
# Adapt ONLY the build-tree copy. Keep upstream clean and fail on source drift.
file(READ "${LIBZT}/src/NodeService.cpp" service)
function(adapt before after)
  string(FIND "${service}" "${before}" offset)
  if(offset EQUAL -1)
    message(FATAL_ERROR "Unexpected NodeService.cpp source")
  endif()
  string(REPLACE "${before}" "${after}" patched "${service}")
  set(service "${patched}" PARENT_SCOPE)
endfunction()
adapt("#include \"NodeService.hpp\"" "#include \"NodeService.hpp\"\n#include \"EvaWorlds.hpp\"")
adapt("if (_userDefinedWorld) {" [=[
            if (!_userDefinedWorld || _rootsDataLen <= 0 || static_cast<unsigned>(_rootsDataLen) > maxlen)
                return -1; // use built-in roots, never an old disk cache
            {]=])
adapt("case ZT_STATE_OBJECT_IDENTITY_PUBLIC:\n            keylen =" [=[case ZT_STATE_OBJECT_MOON:
            return EvaWorlds::readMoon(id[0], data, maxlen);
        case ZT_STATE_OBJECT_IDENTITY_PUBLIC:
            keylen =]=])
adapt("memcpy(_rootsData, data, len);" [=[if (len > sizeof(_rootsData)) return;
            memcpy(_rootsData, data, len);
            _rootsDataLen = len;]=])
adapt("_node = new Node(this, (void*)0, &cb, OSUtils::now());" [=[_node = new Node(this, (void*)0, &cb, OSUtils::now());
            const bool ok = EvaWorlds::loadAndCheck(*_node);
            EvaWorlds::ready(ok);
            if (!ok) return ONE_UNRECOVERABLE_ERROR;]=])
file(CONFIGURE OUTPUT "${CMAKE_CURRENT_BINARY_DIR}/NodeService.cpp" CONTENT "${service}" @ONLY)
file(GLOB sdk_sources "${LIBZT}/src/*.cpp")
list(REMOVE_ITEM sdk_sources "${LIBZT}/src/NodeService.cpp")
set_property(TARGET zt_pic PROPERTY SOURCES ${sdk_sources}
  "${CMAKE_CURRENT_BINARY_DIR}/NodeService.cpp" "${CMAKE_CURRENT_SOURCE_DIR}/EvaWorlds.cpp")
target_include_directories(zt_pic PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}")
if(ANDROID_ABI STREQUAL "arm64-v8a")
  target_compile_options(zt_pic PRIVATE -march=armv8-a+crypto)
endif()

add_library(eva_zt SHARED EvaZt.cpp)
add_executable(eva_world_test EXCLUDE_FROM_ALL tests/WorldTest.cpp)
foreach(target eva_zt eva_world_test)
  target_include_directories(${target} PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}" "${LIBZT}/include"
    "${LIBZT}/ext/ZeroTierOne/node" "${LIBZT}/ext/ZeroTierOne/include")
  target_compile_features(${target} PRIVATE cxx_std_17)
  target_link_options(${target} PRIVATE -Wl,-z,max-page-size=16384 -Wl,--exclude-libs,ALL)
  target_link_libraries(${target} PRIVATE zt_pic lwip_pic zto_pic natpmp_pic miniupnpc_pic android log)
endforeach()
