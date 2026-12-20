cmake_minimum_required(VERSION 3.20)

# Honor CMAKE_MSVC_RUNTIME_LIBRARY so Release uses /MT (static CRT) cleanly.
if(POLICY CMP0091)
  cmake_policy(SET CMP0091 NEW)
endif()

project(meeting-relay-win-helper VERSION 1.0.0 LANGUAGES CXX)

if(NOT WIN32)
  message(FATAL_ERROR "meeting-relay-win-helper can only be built on Windows.")
endif()

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# Statically link MSVC runtime (/MT in Release, /MTd in Debug) so the helper
# runs on any Windows 10/11 machine with zero VC++ redistributable DLLs.
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

add_executable(meeting-relay-win-helper
  src/main.cpp
  src/guids.cpp
  src/util.cpp
  src/devices.cpp
  src/detect.cpp
  src/resampler.cpp
  src/wav_writer.cpp
  src/recorder.cpp
)

# Output consistently to <build>/Release/meeting-relay-win-helper.exe for both
# single-config generators (Ninja) and multi-config generators (VS 2022).
set_target_properties(meeting-relay-win-helper PROPERTIES
  OUTPUT_NAME "meeting-relay-win-helper"
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/Release"
  RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/Release"
  RUNTIME_OUTPUT_DIRECTORY_DEBUG "${CMAKE_BINARY_DIR}/Debug"
  RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${CMAKE_BINARY_DIR}/RelWithDebInfo"
  RUNTIME_OUTPUT_DIRECTORY_MINSIZEREL "${CMAKE_BINARY_DIR}/MinSizeRel"
)

target_compile_definitions(meeting-relay-win-helper PRIVATE
  UNICODE
  _UNICODE
  WIN32_LEAN_AND_MEAN
  NOMINMAX
  _WIN32_WINNT=0x0A00
  NTDDI_VERSION=0x0A00000B
)

if(MSVC)
  target_compile_options(meeting-relay-win-helper PRIVATE
    /W4
    /utf-8
    /EHsc
    /Zc:__cplusplus
    /permissive-
    $<$<CONFIG:Release>:/O2 /GL>
  )
  target_link_options(meeting-relay-win-helper PRIVATE
    /SUBSYSTEM:CONSOLE
    $<$<CONFIG:Release>:/LTCG /OPT:REF /OPT:ICF>
  )
endif()

target_link_libraries(meeting-relay-win-helper PRIVATE
  ole32
  mmdevapi
  avrt
  psapi
  user32
  propsys
  uuid
  shlwapi
  ntdll
)
