cmake_minimum_required(VERSION 3.16)
project(cpp_armour LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

find_package(OpenCV REQUIRED COMPONENTS core imgproc objdetect video)

add_library(armour_core src/tracker.cpp)
target_include_directories(armour_core PUBLIC include)

add_library(armour_cv src/cv_pipeline.cpp)
target_include_directories(armour_cv PUBLIC include)
target_link_libraries(armour_cv PUBLIC armour_core)
if(TARGET opencv_core)
  target_link_libraries(armour_cv PUBLIC opencv_core opencv_imgproc opencv_objdetect opencv_video)
else()
  target_link_libraries(armour_cv PUBLIC ${OpenCV_LIBS})
endif()

if(EMSCRIPTEN)
  # OpenCV headers use WASM SIMD intrinsics (always_inline) - every TU that
  # includes them (and the final link) must be compiled with simd128.
  add_compile_options(-msimd128)
  add_executable(cpp-armour src/bindings.cpp)
  target_link_libraries(cpp-armour PRIVATE armour_core armour_cv)
  # Build-tree OpenCVConfig may expose plain library names instead of targets;
  # point the linker at the build lib dir so -lopencv_* / -lzlib resolve.
  if(DEFINED OpenCV_DIR AND EXISTS "${OpenCV_DIR}/lib")
    link_directories("${OpenCV_DIR}/lib")
  endif()
  if(TARGET opencv_core)
    target_link_libraries(cpp-armour PRIVATE opencv_core opencv_imgproc opencv_objdetect opencv_video)
  else()
    target_link_libraries(cpp-armour PRIVATE ${OpenCV_LIBS})
  endif()
  # zlib: OpenCV links its internal copy; grab it if present next to the libs.
  find_library(ARMOUR_ZLIB_A NAMES zlib libz PATHS ${OpenCV_DIR}/lib ${OpenCV_DIR}/3rdparty/lib NO_DEFAULT_PATH)
  if(ARMOUR_ZLIB_A)
    target_link_libraries(cpp-armour PRIVATE ${ARMOUR_ZLIB_A})
  else()
    target_link_libraries(cpp-armour PRIVATE zlib)
  endif()
  target_link_options(cpp-armour PRIVATE
    -msimd128
    --bind
    -O2
    -sMODULARIZE=1
    -sEXPORT_NAME=CppArmour
    -sALLOW_MEMORY_GROWTH=1
    -sFILESYSTEM=1
    -sINITIAL_MEMORY=67108864)
  if(DEFINED FACE_CASCADE AND EXISTS "${FACE_CASCADE}")
    target_link_options(cpp-armour PRIVATE
      "--preload-file" "${FACE_CASCADE}@/haarcascade_frontalface_default.xml")
    message(STATUS "cpp-armour: embedding face cascade ${FACE_CASCADE}")
  endif()
  set_target_properties(cpp-armour PROPERTIES OUTPUT_NAME cpp-armour SUFFIX .js)
else()
  enable_testing()
  add_executable(armour_tests tests/test_main.cpp)
  target_link_libraries(armour_tests PRIVATE armour_core armour_cv)
  add_test(NAME armour_tests COMMAND armour_tests)
endif()
