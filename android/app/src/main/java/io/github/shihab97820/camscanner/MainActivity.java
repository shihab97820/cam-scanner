package io.github.shihab97820.camscanner;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ScannerPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
