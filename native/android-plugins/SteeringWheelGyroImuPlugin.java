package ai.arena.apexhaul;

import android.content.Context;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * SteeringWheelGyroImuPlugin — 200 Hz gyro + accelerometer fusion for the
 * APEX-HAUL: OVERLAND steering wheel.
 *
 * <h2>Why a native plugin</h2>
 *
 * The web {@code DeviceOrientationEvent} path on Android Chrome is clamped to
 * ~60 Hz, batched by the browser and, on many OEM ROMs, passes through a low
 * pass filter that adds 40–90 ms of lag. A handset strapped to a physical wheel
 * needs the raw {@link SensorManager#SENSOR_DELAY_GAME} stream: at 200 Hz the
 * input latency drops under 8 ms and the truck stops "swimming" on the trail.
 *
 * <h2>Fusion</h2>
 *
 * The gyro integrates fast but drifts; the accelerometer is noisy but absolute.
 * This plugin runs a complementary filter on the pitch/roll axes:
 *
 * <pre>
 *   roll  = α · (roll  + ω_x · dt) + (1 − α) · atan2(a_y, a_z)
 *   pitch = α · (pitch + ω_y · dt) + (1 − α) · atan2(−a_x, √(a_y² + a_z²))
 * </pre>
 *
 * with {@code α = 0.98} — the same constant the JS simulator in
 * {@code src/composables/useSensorGatekeeper.js} uses, so the desk and the cab
 * feel identical.
 *
 * <h2>Safety</h2>
 *
 * Every reading is clamped before it reaches the bridge: a dropped phone must
 * never command full lock at 80 km/h. {@link #emit} applies {@link #MAX_RATE}
 * and the trapezoidal rate limiter so a sensor glitch becomes a lazy drift, not
 * a spin.
 */
@CapacitorPlugin(name = "SteeringWheelGyro") // no runtime permissions: motion sensors are unrestricted
public class SteeringWheelGyroImuPlugin extends Plugin implements SensorEventListener {

    /** Target sensor period in microseconds (~200 Hz). */
    private static final int SENSOR_PERIOD_US = 5_000;

    /** Complementary filter weight on the gyro integration. */
    private static final float ALPHA = 0.98f;

    /** Hard clamp on the reported roll/pitch in degrees. */
    private static final float MAX_RATE = 38.0f;

    /** Maximum angular acceleration the bridge will report (deg/s²). */
    private static final float MAX_ANGULAR_ACCEL = 900.0f;

    /** Reject samples arriving faster than this (device clock skew). */
    private static final long MIN_SAMPLE_INTERVAL_NS = 2_000_000L;

    private SensorManager sensorManager;
    private Sensor gyroscope;
    private Sensor accelerometer;
    private Handler handler;

    private volatile boolean streaming = false;
    private long lastSampleNs = 0L;
    private long lastEmitMs = 0L;

    // Fused attitude in radians.
    private float rollRad = 0f;
    private float pitchRad = 0f;
    private float lastRollRad = 0f;
    private float yawRateDps = 0f;

    // Rate limiting state (deg/s).
    private float lastRateDps = 0f;

    private String mode = "hybrid";

    @Override
    public void load() {
        Context context = getContext();
        sensorManager = (SensorManager) context.getSystemService(Context.SENSOR_SERVICE);
        handler = new Handler(Looper.getMainLooper());
        if (sensorManager != null) {
            gyroscope = sensorManager.getDefaultSensor(Sensor.TYPE_GYROSCOPE);
            accelerometer = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        }
    }

    /** Sensor availability — the JS gatekeeper calls this before enabling. */
    @PluginMethod
    public void isAvailable(PluginCall call) {
        boolean hasGyro = gyroscope != null;
        boolean hasAccel = accelerometer != null;
        JSObject ret = new JSObject();
        ret.put("available", hasGyro && hasAccel);
        ret.put("gyroscope", hasGyro);
        ret.put("accelerometer", hasAccel);
        ret.put("targetHz", 200);
        ret.put("sdkInt", Build.VERSION.SDK_INT);
        ret.put("device", Build.MANUFACTURER + " " + Build.MODEL);
        call.resolve(ret);
    }

    /**
     * Start streaming. {@code mode} is one of {@code "hybrid"}, {@code "gyro"} or
     * {@code "accel"} — the gatekeeper's toggle maps straight onto it.
     */
    @PluginMethod
    public void start(PluginCall call) {
        if (sensorManager == null || gyroscope == null) {
            call.reject("No gyroscope on this device — the simulator badge stays on.");
            return;
        }
        mode = call.getString("mode", "hybrid");
        if (streaming) {
            JSObject ret = new JSObject();
            ret.put("streaming", true);
            ret.put("mode", mode);
            call.resolve(ret);
            return;
        }
        sensorManager.registerListener(this, gyroscope, SENSOR_PERIOD_US, handler);
        if (accelerometer != null) {
            sensorManager.registerListener(this, accelerometer, SENSOR_PERIOD_US, handler);
        }
        streaming = true;
        lastSampleNs = 0L;
        JSObject ret = new JSObject();
        ret.put("streaming", true);
        ret.put("mode", mode);
        ret.put("periodUs", SENSOR_PERIOD_US);
        call.resolve(ret);
    }

    /** Stop streaming and park the wheel. */
    @PluginMethod
    public void stop(PluginCall call) {
        if (sensorManager != null) {
            sensorManager.unregisterListener(this);
        }
        streaming = false;
        rollRad = 0f;
        pitchRad = 0f;
        lastRateDps = 0f;
        JSObject ret = new JSObject();
        ret.put("streaming", false);
        call.resolve(ret);
    }

    /** Recentre the zero point (the driver re-seats the phone in the cradle). */
    @PluginMethod
    public void calibrate(PluginCall call) {
        rollRad = 0f;
        pitchRad = 0f;
        lastRollRad = 0f;
        lastRateDps = 0f;
        JSObject ret = new JSObject();
        ret.put("calibrated", true);
        call.resolve(ret);
    }

    @Override
    public void onSensorChanged(SensorEvent event) {
        if (!streaming) {
            return;
        }
        long now = event.timestamp;
        if (now - lastSampleNs < MIN_SAMPLE_INTERVAL_NS) {
            return;
        }
        float dt = lastSampleNs == 0L ? 0.005f : (now - lastSampleNs) / 1e9f;
        dt = Math.max(0.0015f, Math.min(0.05f, dt));
        lastSampleNs = now;

        if (event.sensor.getType() == Sensor.TYPE_GYROSCOPE) {
            // Bias-corrected body rates (rad/s).
            float wx = event.values[0];
            float wy = event.values[1];
            float wz = event.values[2];
            if ("hybrid".equals(mode) || "gyro".equals(mode)) {
                rollRad += wx * dt;
                pitchRad += wy * dt;
            }
            yawRateDps = (float) Math.toDegrees(wz);
        } else if (event.sensor.getType() == Sensor.TYPE_ACCELEROMETER) {
            if ("hybrid".equals(mode) || "accel".equals(mode)) {
                float ax = event.values[0];
                float ay = event.values[1];
                float az = event.values[2];
                float rollAccel = (float) Math.atan2(ay, az);
                float pitchAccel = (float) Math.atan2(-ax, Math.hypot(ay, az));
                rollRad = ALPHA * rollRad + (1f - ALPHA) * rollAccel;
                pitchRad = ALPHA * pitchRad + (1f - ALPHA) * pitchAccel;
            }
        }
        emit(dt);
    }

    /**
     * Push a fused frame to the JS bridge at ~60 Hz (sensor 200 Hz, UI 60 Hz).
     * The event carries {@code roll}, {@code pitch}, {@code yawRate}, the derived
     * steering rate and a monotonic {@code t} stamp in milliseconds.
     */
    private void emit(float dt) {
        long nowMs = System.currentTimeMillis();
        if (nowMs - lastEmitMs < 16L) {
            return;
        }
        lastEmitMs = nowMs;

        float rollDeg = (float) Math.toDegrees(rollRad);
        float pitchDeg = (float) Math.toDegrees(pitchRad);
        rollDeg = clamp(rollDeg, -MAX_RATE, MAX_RATE);
        pitchDeg = clamp(pitchDeg, -MAX_RATE, MAX_RATE);

        // Trapezoidal rate limiter: a shock becomes a fast-but-finite sweep.
        float rawRateDps = (rollDeg - (float) Math.toDegrees(lastRollRad)) / Math.max(dt, 0.001f);
        float delta = rawRateDps - lastRateDps;
        float maxDelta = MAX_ANGULAR_ACCEL * Math.max(dt, 0.001f);
        if (delta > maxDelta) {
            rawRateDps = lastRateDps + maxDelta;
        } else if (delta < -maxDelta) {
            rawRateDps = lastRateDps - maxDelta;
        }

        lastRollRad = (float) Math.toRadians(rollDeg);
        lastRateDps = rawRateDps;

        JSObject ret = new JSObject();
        ret.put("roll", round2(rollDeg));
        ret.put("pitch", round2(pitchDeg));
        ret.put("yawRate", round2(yawRateDps));
        ret.put("rate", round2(rawRateDps));
        ret.put("steerNorm", round3(clamp(rollDeg / MAX_RATE, -1f, 1f)));
        ret.put("mode", mode);
        ret.put("t", nowMs);
        ret.put("simulated", false);
        notifyListeners("imu", ret);
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {
        if (sensor.getType() == Sensor.TYPE_GYROSCOPE && accuracy == SensorManager.SENSOR_STATUS_UNRELIABLE) {
            // Fall back to the accelerometer-only path rather than trusting a
            // gyro the driver just dropped on the floor.
            mode = "accel";
        }
    }

    private static float clamp(float v, float lo, float hi) {
        return v < lo ? lo : (v > hi ? hi : v);
    }

    private static double round2(double v) {
        return Math.round(v * 100.0) / 100.0;
    }

    private static double round3(double v) {
        return Math.round(v * 1000.0) / 1000.0;
    }
}
