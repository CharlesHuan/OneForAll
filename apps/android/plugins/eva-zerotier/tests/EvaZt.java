package app.eva.remote.clean;

import java.io.File;
import java.nio.file.Files;
import java.security.SecureRandom;

// Standalone ART smoke test, compiled only by tests/run.ps1 -WithJni.
// This class is never added to the Android application.
public final class EvaZt {
    private native boolean validate(byte[] file, boolean moon);
    private native long worldId(byte[] file, boolean moon);
    private native boolean start(String directory, byte[] planet, byte[][] moons, long networkId);
    private native String status();
    private native int connect(String host, int port, int timeoutMs);

    private static void require(boolean ok, String step) {
        if (!ok) throw new AssertionError("JNI check failed: " + step);
    }

    public static void main(String[] args) throws Exception {
        File dir = new File(args[0]);
        String mode = args[1];
        System.load(new File(dir, "libeva_zt.so").getPath());
        EvaZt zt = new EvaZt();
        byte[] p = Files.readAllBytes(new File(dir, "clean.planet").toPath());
        byte[] m = Files.readAllBytes(new File(dir, "clean.moon").toPath());
        byte[] m2 = Files.readAllBytes(new File(dir, "clean2.moon").toPath());
        byte[] damaged = Files.readAllBytes(new File(dir, "invalid.moon").toPath());
        require(zt.validate(p, false) && zt.validate(m, true) && zt.validate(m2, true), "valid definitions");
        require(zt.worldId(m, true) != 0 && zt.worldId(m2, true) != 0 && zt.worldId(m, true) != zt.worldId(m2, true), "moon ids");
        require(!zt.validate(damaged, true) && !zt.validate(p, true), "invalid definitions");
        require("off||".equals(zt.status()), "initial state");
        long network = new SecureRandom().nextLong() | 1L;
        if ("invalid".equals(mode)) {
            require(!zt.start(dir.getPath(), p, new byte[][] { damaged }, network), "reject corrupt input at start");
            require("error||".equals(zt.status()), "invalid input status");
        } else {
            boolean both = "both".equals(mode);
            boolean multi = "multi-moon".equals(mode);
            byte[][] moons = multi ? new byte[][] { m, m2 }
                : (both || "moon".equals(mode) ? new byte[][] { m } : null);
            require(zt.start(dir.getPath(), both || "planet".equals(mode) ? p : null, moons, network), "start");
            long end = System.nanoTime() + 25_000_000_000L;
            while (zt.status().startsWith("starting|") && System.nanoTime() < end) {
                Thread.sleep(50);
            }
            String[] status = zt.status().split("\\|", -1);
            require(status.length == 3 && "connecting".equals(status[0]) &&
                status[1].matches("[0-9a-f]{10}") && status[2].isEmpty(), "offline state");
            require(!zt.start(dir.getPath(), p, new byte[][] { m }, network), "deny duplicate start");
        }
        require(zt.connect("203.0.113.2", 443, 250) == -1, "offline dial");
        System.out.println("PASS JNI " + mode + " (no route)");
        System.out.flush();
        Runtime.getRuntime().halt(0);
    }
}
