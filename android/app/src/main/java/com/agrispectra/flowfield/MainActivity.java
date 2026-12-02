package com.agrispectra.flowfield;

import android.content.Intent;
import android.hardware.usb.UsbManager;
import android.os.Bundle;
import android.webkit.WebView;
import com.agrispectra.flowfield.plugins.SoilUsbSerialPlugin;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SoilUsbSerialPlugin.class);
        super.onCreate(savedInstanceState);
        // If Android cold-started this Activity directly from the OTG/USB
        // chooser (app wasn't already running), the attach intent is the
        // launch intent here, not delivered via onNewIntent() - handle both.
        Intent launchIntent = getIntent();
        if (launchIntent != null && UsbManager.ACTION_USB_DEVICE_ATTACHED.equals(launchIntent.getAction())) {
            SoilUsbSerialPlugin.notifyDeviceAttachedFromIntent(this, launchIntent);
        }
    }

    @Override
    public void onStart() {
        super.onStart();
        try {
            WebView webView = this.getBridge().getWebView();
            if (webView != null) {
                webView.getSettings().setGeolocationEnabled(true);
                webView.getSettings().setDatabaseEnabled(true);
                webView.getSettings().setDomStorageEnabled(true);
            }
        } catch (Exception ignored) {}
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (UsbManager.ACTION_USB_DEVICE_ATTACHED.equals(intent.getAction())) {
            SoilUsbSerialPlugin.notifyDeviceAttachedFromIntent(this, intent);
        }
    }
}
