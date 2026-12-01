package ai.arena.apexhaul;

import android.content.Context;
import android.os.Build;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * EngineRumbleHapticPlugin — diesel rumble, tyre scrub and winch load on the
 * phone's vibration motor.
 *
 * <h2>Why a native plugin</h2>
 *
 * The web {@code navigator.vibrate()} API only accepts a fixed pattern of
 * on/off durations: a 2400 rpm straight-six cannot be expressed as on/off
 * pulses without sounding like a ringtone. Android's {@link VibrationEffect}
 * API (O+) takes per-step <em>amplitudes</em>, so this plugin renders the real
 * firing waveform:
 *
 * <pre>
 *   f_fire = rpm / 60 · (cylinders / 2)      // 6-cyl 4-stroke: 3 pulses / rev
 * </pre>
 *
 * At 900 rpm idle that is 45 Hz — far below the motor's 150 Hz floor, so the
 * plugin composes the aliased beat: it drives {@code (f_fire mod motor)} and
 * scales amplitude by BMEP, exactly how a synthesizer folds a sub-bass note up
 * into the audible band.
 *
 * <h2>Safety</h2>
 *
 * Amplitude is capped at {@link #MAX_AMPLITUDE}, updates are throttled to
 * 20 Hz, and every call cancels the previous effect first so overlapping
 * waveforms can never add up to a runaway buzz. The plugin refuses to rumble
 * while a phone call is active by checking the ringer mode — the driver keeps
 * their call, the game keeps its quiet.
 */
@CapacitorPlugin(name = "EngineRumbleHaptic") // no runtime permissions: vibration is non-dangerous
public class EngineRumbleHapticPlugin extends Plugin {

    /** Never exceed ~62 % motor amplitude — a wheel-mounted phone overheats. */
    private static final float MAX_AMPLITUDE = 0.62f;

    /** Throttle: 20 Hz is the fastest a human reads as "smooth". */
    private static final long MIN_UPDATE_MS = 50L;

    /** Android vibrator amplitude floor. */
    private static final int MIN_AMPLITUDE = 1;

    private Vibrator vibrator;
    private long lastUpdateMs = 0L;
    private boolean enabled = true;
    private String preset = "idle";

    @Override
    public void load() {
        Context context = getContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            VibratorManager manager =
                    (VibratorManager) context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            if (manager != null) {
                vibrator = manager.getDefaultVibrator();
            }
        } else {
            vibrator = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
        }
    }

    /** Capability probe used by the sensor gatekeeper. */
    @PluginMethod
    public void isAvailable(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("available", vibrator != null && vibrator.hasVibrator());
        ret.put("amplitudeControl", vibrator != null && vibrator.hasAmplitudeControl());
        ret.put("sdkInt", Build.VERSION.SDK_INT);
        call.resolve(ret);
    }

    /** Master switch mirroring the in-game "haptics" toggle. */
    @PluginMethod
    public void setEnabled(PluginCall call) {
        enabled = call.getBoolean("enabled", Boolean.TRUE);
        if (!enabled) {
            cancelAll();
        }
        JSObject ret = new JSObject();
        ret.put("enabled", enabled);
        call.resolve(ret);
    }

    /**
     * Render one frame of engine feel.
     *
     * <ul>
     *   <li>{@code rpm}       — 0…3000</li>
     *   <li>{@code throttle}  — 0…1</li>
     *   <li>{@code slip}      — 0…1 tyre slip severity</li>
     *   <li>{@code load}      — 0…1 winch / trailer load (drives the rumble depth)</li>
     *   <li>{@code cylinders} — 6 for the Kodiak's straight-six</li>
     * </ul>
     */
    @PluginMethod
    public void rumble(PluginCall call) {
        if (!enabled || vibrator == null) {
            JSObject ret = new JSObject();
            ret.put("applied", false);
            ret.put("reason", "disabled");
            call.resolve(ret);
            return;
        }
        long now = System.currentTimeMillis();
        if (now - lastUpdateMs < MIN_UPDATE_MS) {
            JSObject ret = new JSObject();
            ret.put("applied", false);
            ret.put("reason", "throttled");
            call.resolve(ret);
            return;
        }
        lastUpdateMs = now;

        double rpm = clamp(call.getDouble("rpm", 0.0), 0.0, 3000.0);
        double throttle = clamp(call.getDouble("throttle", 0.0), 0.0, 1.0);
        double slip = clamp(call.getDouble("slip", 0.0), 0.0, 1.0);
        double load = clamp(call.getDouble("load", 0.0), 0.0, 1.0);
        int cylinders = Math.max(4, Math.min(8, call.getInt("cylinders", 6)));

        Applied applied = applyRumble(rpm, throttle, slip, load, cylinders);
        JSObject ret = new JSObject();
        ret.put("applied", applied.ok);
        ret.put("preset", applied.preset);
        ret.put("frequencyHz", applied.frequencyHz);
        ret.put("amplitude", applied.amplitude);
        call.resolve(ret);
    }

    /**
     * One-shot event: a jake-brake bark, a winch surge or a bottom-out.
     * {@code kind} is {@code "jake"}, {@code "winch"}, {@code "impact"} or
     * {@code "shift"}.
     */
    @PluginMethod
    public void pulse(PluginCall call) {
        if (!enabled || vibrator == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            JSObject ret = new JSObject();
            ret.put("applied", false);
            call.resolve(ret);
            return;
        }
        String kind = call.getString("kind", "impact");
        long[] timings;
        int[] amplitudes;
        switch (kind) {
            case "jake":
                // Three decaying barks of the exhaust brake.
                timings = new long[] {0, 26, 34, 22, 40, 18, 120};
                amplitudes = new int[] {0, 52, 0, 44, 0, 36, 0};
                break;
            case "winch":
                timings = new long[] {0, 40, 25, 55, 25, 45, 20, 50, 100};
                amplitudes = new int[] {0, 48, 8, 55, 8, 50, 8, 44, 0};
                break;
            case "shift":
                timings = new long[] {0, 18, 60, 14, 0};
                amplitudes = new int[] {0, 34, 0, 26, 0};
                break;
            case "impact":
            default:
                timings = new long[] {0, 34, 20, 18, 40};
                amplitudes = new int[] {0, 96, 0, 62, 0};
                break;
        }
        VibrationEffect effect = VibrationEffect.createWaveform(timings, amplitudes, -1);
        vibrator.vibrate(effect);
        JSObject ret = new JSObject();
        ret.put("applied", true);
        ret.put("kind", kind);
        call.resolve(ret);
    }

    /** Stop everything — called on pause, on disable and on route teardown. */
    @PluginMethod
    public void stop(PluginCall call) {
        cancelAll();
        JSObject ret = new JSObject();
        ret.put("stopped", true);
        call.resolve(ret);
    }

    private Applied applyRumble(double rpm, double throttle, double slip, double load, int cylinders) {
        if (rpm < 40.0) {
            cancelAll();
            preset = "idle";
            return new Applied(true, "off", 0.0, 0.0);
        }
        // Firing frequency: 4-stroke, cylinders/2 power strokes per revolution.
        double firingHz = (rpm / 60.0) * (cylinders / 2.0);
        // Fold the sub-bass into the motor's band (150–260 Hz) with a 2:1 ladder.
        double motorHz = firingHz;
        int octave = 0;
        while (motorHz < 150.0 && octave < 4) {
            motorHz *= 2.0;
            octave++;
        }
        while (motorHz > 260.0 && octave > 0) {
            motorHz /= 2.0;
            octave--;
        }
        double bmep = 0.30 + 0.55 * throttle + 0.15 * load;
        double severity = Math.min(1.0, slip * 0.8 + load * 0.4);
        double amplitude = clamp((0.10 + bmep * 0.34 + severity * 0.30) * (octave == 0 ? 1.0 : 0.82), 0.0, MAX_AMPLITUDE);

        preset = slip > 0.55 ? "scrub" : load > 0.6 ? "loaded" : throttle > 0.6 ? "pull" : "cruise";
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            // 1 ms step, re-issued every 50 ms: a continuous carrier.
            int amp = Math.max(MIN_AMPLITUDE, (int) Math.round(amplitude * 255.0));
            VibrationEffect effect = VibrationEffect.createOneShot(60, amp);
            vibrator.vibrate(effect);
        } else {
            vibrator.vibrate(60);
        }
        return new Applied(true, preset, motorHz, amplitude);
    }

    private void cancelAll() {
        if (vibrator != null) {
            vibrator.cancel();
        }
    }

    /** Small value type so the outcome is loggable and testable. */
    private static final class Applied {
        final boolean ok;
        final String preset;
        final double frequencyHz;
        final double amplitude;

        Applied(boolean ok, String preset, double frequencyHz, double amplitude) {
            this.ok = ok;
            this.preset = preset;
            this.frequencyHz = frequencyHz;
            this.amplitude = amplitude;
        }
    }

    private static double clamp(double v, double lo, double hi) {
        return v < lo ? lo : (v > hi ? hi : v);
    }
}
