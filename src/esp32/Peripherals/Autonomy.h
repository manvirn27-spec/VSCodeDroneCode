#ifndef AUTONOMY_H
#define AUTONOMY_H

#include "GPS.h"
#include "Barometer.h"
#include "../Control System/PID.h"

class Autonomy{
    public:
        Autonomy();

        void begin(GPS &gps, Barometer &baro);
        void updateHomePos(GPS &gps, Barometer &baro);
        void updateTargetPos();

        void update(GPS &gps, Barometer &baro);

        void executeAutonomy(GPS &gps, Barometer &baro, double targetAltitude, double targetLatitude, double targetLongitude, double targetYaw, double currentYaw, double dt);

        float getResultingThrottle();
        float getResultingPitch();
        float getResultingRoll();
        float getResultingYaw();
    private:
        double baroPressure = 0.0;

        PID altitudePID;
        PID latitudePID;
        PID longitudePID;
        PID yawPID;

        double targetAlt = 0.0; //TODO: placeholders
        double targetLat = 0.0;
        double targetLon = 0.0;
        double targetYaw = 0.0;

        double baroAltitude = 0.0;
        double gpsLatitude = 0.0;
        double gpsLongitude = 0.0;
        double currentYaw = 0.0;

        double homeAltitude = 0.0;
        double homeLatitude = 0.0;
        double homeLongitude = 0.0;

        float hoverThrottle = 1500.0f; // placeholder value

        double altitudeError = 0.0;
        double latitudeError = 0.0;
        double longitudeError = 0.0;
        double yawError = 0.0;

        float throttleOut = 0.0f;
        float pitchOut = 0.0f;
        float rollOut = 0.0f;
        float yawOut = 0.0f;

        void updateFaults();
        void updateTelemetry();

};

#endif
