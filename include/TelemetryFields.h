#pragma once

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#include <cmath>
#include <limits>

// Telemetry from the flight controller. Fields are declared only here, so the
// flight controller, LoRa sender, receiver and dashboard always agree on them.
// To add one, add a row and set it in FlightController::sendTelemetry, then
// reflash the ESP32, sender and receiver; each reports a mismatch until all three
// match. The build fails if the new field could make the line too long.
//
// Columns:
//   name      Shown by the dashboard. Must match [A-Za-z]\w* and must not be
//             seq, RSSI, SNR or lost, which the receiver adds to each line.
//   type      Integer sent on the wire.
//   scale     Wire units per display unit: 100 sends 1.23 as 123.
//   decimals  Shown by the receiver.
//   unit      Shown after the value.
#define TELEMETRY_FIELDS(X)                       \
    X(uptime,    uint32_t, 1000, 1, "s")          \
    X(armed,     uint8_t,  1,    0, "")           \
    X(throttle,  uint16_t, 1,    0, "us")         \
    X(roll,      int16_t,  100,  1, "")           \
    X(pitch,     int16_t,  100,  1, "")           \
    X(rollRate,  int16_t,  10,   1, "dps")        \
    X(pitchRate, int16_t,  10,   1, "dps")        \
    X(yawRate,   int16_t,  10,   1, "dps")        \
    X(rollSet,   int16_t,  10,   1, "dps")        \
    X(pitchSet,  int16_t,  10,   1, "dps")        \
    X(yawSet,    int16_t,  10,   1, "dps")        \
    X(rollOut,   int16_t,  1,    0, "")           \
    X(pitchOut,  int16_t,  1,    0, "")           \
    X(yawOut,    int16_t,  1,    0, "")           \
    X(alt,       int32_t,  100,  2, "m")

// Set in display units. Fields left unset are sent as missing, which the
// receiver prints as nan, rather than as a plausible 0.
struct TelemetryValues {
#define X(name, type, scale, decimals, unit) double name = NAN;
    TELEMETRY_FIELDS(X)
#undef X
};

// Wire value of a missing field: the most negative value of signed types and
// the largest of unsigned ones. toFixedPoint() clamps real values short of it.
template <typename T>
constexpr T telemetryMissing() {
    return std::numeric_limits<T>::is_signed ? std::numeric_limits<T>::min()
                                             : std::numeric_limits<T>::max();
}

// Converts `value` to the fixed-point integer `value * scale`, rounded and
// clamped to T. NaN becomes telemetryMissing<T>().
template <typename T>
T toFixedPoint(double value, double scale) {
    constexpr T lowest = std::numeric_limits<T>::is_signed ? std::numeric_limits<T>::min() + 1
                                                           : std::numeric_limits<T>::min();
    constexpr T highest = std::numeric_limits<T>::is_signed ? std::numeric_limits<T>::max()
                                                            : std::numeric_limits<T>::max() - 1;
    double scaled = value * scale;
    if (std::isnan(scaled)) {
        return telemetryMissing<T>();
    }
    if (scaled <= lowest) {
        return lowest;
    }
    if (scaled >= highest) {
        return highest;
    }
    return static_cast<T>(std::llround(scaled));
}

constexpr uint32_t fnv1a(const char* text, uint32_t hash = 2166136261u) {
    return *text == '\0' ? hash : fnv1a(text + 1, (hash ^ static_cast<uint8_t>(*text)) * 16777619u);
}

constexpr const char* TELEMETRY_FIELD_DEFINITIONS[] = {
#define X(name, type, scale, decimals, unit) #name " " #type " " #scale " " #decimals " " unit ";",
    TELEMETRY_FIELDS(X)
#undef X
};

// Hashes one definition per call, since hashing the whole list in one string
// would recurse deeper than GCC allows in C++11 constexpr functions.
constexpr uint32_t hashTelemetryFields(size_t index = 0, uint32_t hash = 2166136261u) {
    return index == sizeof(TELEMETRY_FIELD_DEFINITIONS) / sizeof(TELEMETRY_FIELD_DEFINITIONS[0])
               ? hash
               : hashTelemetryFields(index + 1, fnv1a(TELEMETRY_FIELD_DEFINITIONS[index], hash));
}

constexpr uint8_t foldHash(uint32_t hash) {
    return static_cast<uint8_t>(hash ^ (hash >> 8) ^ (hash >> 16) ^ (hash >> 24));
}

// Identifies the field list, so boards built from different lists can tell.
// The ESP32 sends it first on each line and the sender first in each packet.
constexpr uint8_t TELEMETRY_SCHEMA_ID = foldHash(hashTelemetryFields());

constexpr size_t decimalDigits(unsigned long long value) {
    return value < 10 ? 1 : 1 + decimalDigits(value / 10);
}

// Characters in the widest value of T, minus sign included.
template <typename T>
constexpr size_t widestTelemetryValue() {
    return decimalDigits(std::numeric_limits<T>::max()) + (std::numeric_limits<T>::is_signed ? 1 : 0);
}

// The ESP32 sends each reading to the LoRa sender as one line: the schema ID,
// then every field in order, comma separated, newline terminated.
constexpr size_t TELEMETRY_LINE_LONGEST =
    widestTelemetryValue<uint8_t>()
#define X(name, type, scale, decimals, unit) + 1 + widestTelemetryValue<type>()
    TELEMETRY_FIELDS(X)
#undef X
    + 1;

// Bytes in the longest line the ESP32 may send, newline included. It matches
// the ESP32's 128-byte UART FIFO, so sending never stalls the control loop.
// Raising it needs a TX buffer on the ESP32 (Serial0.setTxBufferSize) and a
// sender SERIAL_RX_BUFFER_SIZE that holds a whole line.
constexpr size_t TELEMETRY_LINE_MAX = 128;

static_assert(TELEMETRY_LINE_LONGEST <= TELEMETRY_LINE_MAX,
              "TELEMETRY_FIELDS can produce a line longer than TELEMETRY_LINE_MAX: "
              "remove a field, use a narrower type, or raise the limit");

// Appends `value`, after a comma unless it is the first, if it fits.
inline bool appendTelemetryValue(char* line, size_t size, size_t& length, long long value) {
    int written = snprintf(line + length, size - length, length == 0 ? "%lld" : ",%lld", value);
    if (written < 0 || static_cast<size_t>(written) >= size - length) {
        return false;
    }
    length += written;
    return true;
}

// Writes `values` as one line, without the newline. Returns the line length,
// or 0 if it does not fit in `size` bytes including the terminating null.
inline size_t formatTelemetryLine(char* line, size_t size, const TelemetryValues& values) {
    size_t length = 0;
    if (!appendTelemetryValue(line, size, length, TELEMETRY_SCHEMA_ID)) {
        return 0;
    }
#define X(name, type, scale, decimals, unit)                                                   \
    if (!appendTelemetryValue(line, size, length, toFixedPoint<type>(values.name, scale))) { \
        return 0;                                                                          \
    }
    TELEMETRY_FIELDS(X)
#undef X
    return length;
}
