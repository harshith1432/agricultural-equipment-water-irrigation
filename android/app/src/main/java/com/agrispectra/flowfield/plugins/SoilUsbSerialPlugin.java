package com.agrispectra.flowfield.plugins;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import com.hoho.android.usbserial.driver.Ch34xSerialDriver;
import com.hoho.android.usbserial.driver.ProbeTable;
import com.hoho.android.usbserial.driver.UsbSerialDriver;
import com.hoho.android.usbserial.driver.UsbSerialPort;
import com.hoho.android.usbserial.driver.UsbSerialProber;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.List;
import java.util.Map;

/**
 * Native USB-serial bridge for the 8-in-1 Modbus RTU soil probe (WCH CH340/341/343
 * and compatible USB-to-RS485 adapters). The WebView has no WebUSB/WebSerial on
 * Android, so this plugin talks to the chip directly via usb-serial-for-android and
 * exposes listDevices/connect/transceive/disconnect plus usbAttached/usbDetached
 * events to the JS driver (src/hardware/labartSoilSensorUSB.js).
 */
@CapacitorPlugin(name = "SoilUsbSerial")
public class SoilUsbSerialPlugin extends Plugin {

    private static final String TAG = "SoilUsbSerial";
    private static final String ACTION_USB_PERMISSION = "com.agrispectra.flowfield.USB_PERMISSION";

    private static SoilUsbSerialPlugin instance;

    private UsbSerialProber prober;
    private UsbSerialPort activePort;
    private UsbDeviceConnection activeConnection;

    private PluginCall pendingConnectCall;
    private UsbDevice pendingDevice;
    private boolean receiversRegistered = false;

    @Override
    public void load() {
        instance = this;
        Log.d(TAG, "load(): SoilUsbSerialPlugin registered");

        ProbeTable table = UsbSerialProber.getDefaultProbeTable();
        // Make sure every WCH CH34x PID found in Soil_Detector_1.0.1.apk resolves to
        // the CH34x driver even if the bundled library's default table is missing one.
        table.addProduct(0x1A86, 0x7523, Ch34xSerialDriver.class);
        table.addProduct(0x1A86, 0x5523, Ch34xSerialDriver.class);
        table.addProduct(0x1A86, 0x5512, Ch34xSerialDriver.class);
        table.addProduct(0x1A86, 0x55D4, Ch34xSerialDriver.class);
        prober = new UsbSerialProber(table);

        registerReceiversSafely();
    }

    private void registerReceiversSafely() {
        if (receiversRegistered) return;
        Context context = getContext();
        if (context == null) return;
        try {
            IntentFilter permissionFilter = new IntentFilter(ACTION_USB_PERMISSION);
            IntentFilter detachFilter = new IntentFilter(UsbManager.ACTION_USB_DEVICE_DETACHED);
            if (Build.VERSION.SDK_INT >= 33) {
                context.registerReceiver(usbPermissionReceiver, permissionFilter, Context.RECEIVER_NOT_EXPORTED);
                context.registerReceiver(usbDetachReceiver, detachFilter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                context.registerReceiver(usbPermissionReceiver, permissionFilter);
                context.registerReceiver(usbDetachReceiver, detachFilter);
            }
            receiversRegistered = true;
        } catch (Exception ignored) {}
    }

    @Override
    protected void handleOnDestroy() {
        super.handleOnDestroy();
        Context context = getContext();
        if (context != null && receiversRegistered) {
            try { context.unregisterReceiver(usbPermissionReceiver); } catch (Exception ignored) {}
            try { context.unregisterReceiver(usbDetachReceiver); } catch (Exception ignored) {}
            receiversRegistered = false;
        }
        closeActivePortQuietly();
        instance = null;
    }

    @PluginMethod
    public void listDevices(PluginCall call) {
        UsbManager manager = (UsbManager) getContext().getSystemService(Context.USB_SERVICE);
        List<UsbSerialDriver> drivers = prober.findAllDrivers(manager);
        Log.d(TAG, "listDevices: raw UsbManager.getDeviceList()=" + manager.getDeviceList().size()
                + " driverProbeMatches=" + drivers.size());
        for (UsbDevice raw : manager.getDeviceList().values()) {
            Log.d(TAG, "  raw USB device: id=" + raw.getDeviceId()
                    + " vid=0x" + Integer.toHexString(raw.getVendorId())
                    + " pid=0x" + Integer.toHexString(raw.getProductId())
                    + " name=" + raw.getDeviceName()
                    + " class=" + raw.getDeviceClass() + " subclass=" + raw.getDeviceSubclass());
        }

        JSArray arr = new JSArray();
        for (UsbSerialDriver d : drivers) {
            UsbDevice dev = d.getDevice();
            Log.d(TAG, "  driver match: " + d.getClass().getSimpleName()
                    + " vid=0x" + Integer.toHexString(dev.getVendorId())
                    + " pid=0x" + Integer.toHexString(dev.getProductId())
                    + " hasPermission=" + manager.hasPermission(dev));
            JSObject o = new JSObject();
            o.put("deviceId", dev.getDeviceId());
            o.put("vendorId", dev.getVendorId());
            o.put("productId", dev.getProductId());
            o.put("productName", dev.getProductName() != null ? dev.getProductName() : "");
            o.put("driverName", d.getClass().getSimpleName());
            o.put("hasPermission", manager.hasPermission(dev));
            arr.put(o);
        }

        JSObject ret = new JSObject();
        ret.put("devices", arr);
        call.resolve(ret);
    }

    @PluginMethod
    public void connect(PluginCall call) {
        Integer deviceId = call.getInt("deviceId");
        Log.d(TAG, "connect() called with deviceId=" + deviceId + " baudRate=" + call.getInt("baudRate"));
        if (deviceId == null) {
            call.reject("deviceId is required");
            return;
        }

        UsbManager manager = (UsbManager) getContext().getSystemService(Context.USB_SERVICE);
        UsbDevice target = null;
        for (Map.Entry<String, UsbDevice> entry : manager.getDeviceList().entrySet()) {
            if (entry.getValue().getDeviceId() == deviceId) {
                target = entry.getValue();
                break;
            }
        }
        if (target == null) {
            Log.e(TAG, "connect(): USB_DEVICE_NOT_FOUND for deviceId=" + deviceId
                    + " (currently attached: " + manager.getDeviceList().size() + " devices)");
            call.reject("USB_DEVICE_NOT_FOUND");
            return;
        }

        boolean hasPermission = manager.hasPermission(target);
        Log.d(TAG, "connect(): target found vid=0x" + Integer.toHexString(target.getVendorId())
                + " pid=0x" + Integer.toHexString(target.getProductId()) + " hasPermission=" + hasPermission);

        if (!hasPermission) {
            registerReceiversSafely();
            pendingConnectCall = call;
            pendingDevice = target;

            Intent intent = new Intent(ACTION_USB_PERMISSION);
            intent.setPackage(getContext().getPackageName());
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                flags |= PendingIntent.FLAG_MUTABLE;
            }
            PendingIntent permissionIntent = PendingIntent.getBroadcast(getContext(), 0, intent, flags);
            Log.d(TAG, "connect(): requesting USB permission via PendingIntent, action=" + ACTION_USB_PERMISSION);
            manager.requestPermission(target, permissionIntent);
            // Resolved asynchronously from usbPermissionReceiver -> doConnect/reject.
            return;
        }

        doConnect(call, target);
    }

    private void doConnect(PluginCall call, UsbDevice device) {
        try {
            UsbManager manager = (UsbManager) getContext().getSystemService(Context.USB_SERVICE);
            UsbSerialDriver driver = null;
            for (UsbSerialDriver d : prober.findAllDrivers(manager)) {
                if (d.getDevice().getDeviceId() == device.getDeviceId()) {
                    driver = d;
                    break;
                }
            }
            if (driver == null) {
                Log.e(TAG, "doConnect(): NO_DRIVER_FOR_DEVICE deviceId=" + device.getDeviceId());
                call.reject("NO_DRIVER_FOR_DEVICE");
                return;
            }
            Log.d(TAG, "doConnect(): using driver " + driver.getClass().getSimpleName()
                    + " ports=" + driver.getPorts().size());

            closeActivePortQuietly();

            UsbDeviceConnection connection = manager.openDevice(driver.getDevice());
            if (connection == null) {
                Log.e(TAG, "doConnect(): USB_OPEN_FAILED (openDevice returned null)");
                call.reject("USB_OPEN_FAILED");
                return;
            }

            UsbSerialPort port = driver.getPorts().get(0);
            port.open(connection);

            int baud = call.getInt("baudRate", 9600);
            int dataBits = call.getInt("dataBits", 8);
            int stopBitsArg = call.getInt("stopBits", 1);
            int parityArg = call.getInt("parity", 0);

            int stopBitsConst = (stopBitsArg == 2) ? UsbSerialPort.STOPBITS_2 : UsbSerialPort.STOPBITS_1;
            int parityConst;
            switch (parityArg) {
                case 1: parityConst = UsbSerialPort.PARITY_ODD; break;
                case 2: parityConst = UsbSerialPort.PARITY_EVEN; break;
                default: parityConst = UsbSerialPort.PARITY_NONE;
            }

            port.setParameters(baud, dataBits, stopBitsConst, parityConst);
            // Critical for powering/biasing certain USB-RS485 dongles.
            port.setDTR(true);
            port.setRTS(true);
            Log.d(TAG, "doConnect(): port opened OK baud=" + baud + " dataBits=" + dataBits
                    + " stopBits=" + stopBitsArg + " parity=" + parityArg);

            activePort = port;
            activeConnection = connection;

            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("deviceId", device.getDeviceId());
            ret.put("baudRate", baud);
            call.resolve(ret);
        } catch (IOException e) {
            Log.e(TAG, "doConnect(): USB_CONNECT_FAILED", e);
            call.reject("USB_CONNECT_FAILED: " + e.getMessage(), e);
        } catch (Exception e) {
            Log.e(TAG, "doConnect(): USB_CONNECT_FAILED", e);
            call.reject("USB_CONNECT_FAILED: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void transceive(PluginCall call) {
        if (activePort == null) {
            Log.e(TAG, "transceive(): NOT_CONNECTED (activePort is null)");
            call.reject("NOT_CONNECTED");
            return;
        }
        String hex = call.getString("hex");
        if (hex == null) {
            call.reject("hex is required");
            return;
        }
        int timeoutMs = call.getInt("timeoutMs", 900);
        int maxBytes = call.getInt("maxBytes", 64);

        try {
            byte[] txBytes = hexToBytes(hex);
            Log.d(TAG, "transceive(): TX=" + hex + " timeoutMs=" + timeoutMs);

            // Drain any stale RX bytes left over from a previous exchange.
            byte[] drain = new byte[256];
            int drained;
            while ((drained = activePort.read(drain, 30)) > 0) {
                Log.d(TAG, "transceive(): drained " + drained + " stale bytes: " + bytesToHex(java.util.Arrays.copyOf(drain, drained)));
            }

            activePort.write(txBytes, timeoutMs);

            ByteArrayOutputStream rx = new ByteArrayOutputStream();
            long deadline = System.currentTimeMillis() + timeoutMs;
            byte[] chunk = new byte[64];

            while (System.currentTimeMillis() < deadline && rx.size() < maxBytes) {
                int n = activePort.read(chunk, 120);
                if (n > 0) {
                    rx.write(chunk, 0, n);
                    byte[] soFar = rx.toByteArray();
                    if (soFar.length >= 5) {
                        int fc = soFar[1] & 0xFF;
                        boolean exceptionFrame = (fc & 0x80) != 0;
                        boolean fullFrame = soFar.length >= (3 + (soFar[2] & 0xFF) + 2);
                        if (exceptionFrame || fullFrame) break;
                    }
                }
            }

            byte[] rxBytes = rx.toByteArray();
            Log.d(TAG, "transceive(): RX=" + bytesToHex(rxBytes) + " (" + rxBytes.length + " bytes)");
            JSObject ret = new JSObject();
            ret.put("hex", bytesToHex(rxBytes));
            ret.put("byteCount", rxBytes.length);
            call.resolve(ret);
        } catch (IOException e) {
            Log.e(TAG, "transceive(): USB_TRANSCEIVE_FAILED", e);
            call.reject("USB_TRANSCEIVE_FAILED: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        closeActivePortQuietly();
        JSObject ret = new JSObject();
        ret.put("success", true);
        call.resolve(ret);
    }

    private void closeActivePortQuietly() {
        if (activePort != null) {
            try { activePort.close(); } catch (Exception ignored) {}
        }
        activePort = null;
        if (activeConnection != null) {
            try { activeConnection.close(); } catch (Exception ignored) {}
        }
        activeConnection = null;
    }

    private final BroadcastReceiver usbPermissionReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (!ACTION_USB_PERMISSION.equals(intent.getAction())) return;
            synchronized (SoilUsbSerialPlugin.this) {
                UsbDevice device = getDeviceExtra(intent);
                boolean granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false);
                Log.d(TAG, "usbPermissionReceiver: granted=" + granted
                        + " device=" + (device != null ? ("id=" + device.getDeviceId()) : "null")
                        + " pendingDevice=" + (pendingDevice != null ? ("id=" + pendingDevice.getDeviceId()) : "null")
                        + " pendingConnectCall=" + (pendingConnectCall != null));
                if (pendingConnectCall == null) return;
                // Our PendingIntent is scoped to this package via intent.setPackage(), so we
                // only ever get this broadcast for a device WE requested permission for -
                // if EXTRA_DEVICE comes back null (seen on some OEM skins), still resolve
                // the pending call against pendingDevice instead of leaving the JS promise
                // hanging forever with no visible error.
                UsbDevice resolvedDevice = device != null ? device : pendingDevice;
                if (resolvedDevice != null && pendingDevice != null && resolvedDevice.getDeviceId() == pendingDevice.getDeviceId()) {
                    PluginCall call = pendingConnectCall;
                    pendingConnectCall = null;
                    pendingDevice = null;
                    if (granted) {
                        doConnect(call, resolvedDevice);
                    } else {
                        Log.e(TAG, "usbPermissionReceiver: USB_PERMISSION_DENIED by user/OS");
                        call.reject("USB_PERMISSION_DENIED");
                    }
                } else {
                    Log.e(TAG, "usbPermissionReceiver: device id mismatch or no pending device - leaving call pending");
                }
            }
        }
    };

    private final BroadcastReceiver usbDetachReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (!UsbManager.ACTION_USB_DEVICE_DETACHED.equals(intent.getAction())) return;
            closeActivePortQuietly();
            notifyListeners("usbDetached", new JSObject());
        }
    };

    /**
     * Called from MainActivity.onNewIntent() when the probe is plugged in while the
     * app is already open, so the JS driver can re-attempt the connection instead of
     * requiring an app restart.
     */
    public static void notifyDeviceAttachedFromIntent(Context context, Intent intent) {
        Log.d(TAG, "notifyDeviceAttachedFromIntent(): instance=" + (instance != null));
        if (instance == null) return;
        UsbDevice device = getDeviceExtra(intent);
        JSObject data = new JSObject();
        if (device != null) {
            data.put("deviceId", device.getDeviceId());
            data.put("vendorId", device.getVendorId());
            data.put("productId", device.getProductId());
        }
        instance.notifyListeners("usbAttached", data);
    }

    @SuppressWarnings("deprecation")
    private static UsbDevice getDeviceExtra(Intent intent) {
        if (Build.VERSION.SDK_INT >= 33) {
            return intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice.class);
        }
        return intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
    }

    private static byte[] hexToBytes(String hex) {
        String clean = hex.replace(" ", "");
        int len = clean.length();
        byte[] out = new byte[len / 2];
        for (int i = 0; i < len; i += 2) {
            out[i / 2] = (byte) Integer.parseInt(clean.substring(i, i + 2), 16);
        }
        return out;
    }

    private static String bytesToHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format("%02x", b));
        }
        return sb.toString();
    }
}
