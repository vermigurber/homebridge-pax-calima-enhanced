# Migration and first installation

1. Back up Homebridge locally. Its configuration and backups contain credentials, Bluetooth addresses, child bridge identifiers and pairing data; do not share them.
2. Install `homebridge-pax-calima-enhanced` using the Homebridge UI. Stop the affected child bridge before changing its configuration.
3. For an existing installation of SvaraHome, keep the same child bridge configuration, fan address, PIN and room name. Change only the platform identifier to `homebridge-pax-calima-enhanced.PaxCalima`. Do not pair a second bridge or delete the cache. Use a single fan entry per MAC address.
4. Start the bridge and verify the fan status, Boost, timed Pause and return to automatic mode while physically present. Test optional baseline ventilation separately; omit the baseline profile until the original settings and reference RPM values have been verified with the manufacturer app.

The default Bluetooth backend uses Noble. On Linux, the optional BlueZ D-Bus backend requires a running Bluetooth service and the `dbus-next` dependency in Homebridge's own npm environment. Check the dependency's security and compatibility before installing it; select `bluez` only after a supervised functional test. No PIN, MAC address or raw BLE packet trace should be posted publicly.

If migration fails, revert to the prior plugin configuration and restore the local Homebridge backup if required. Restore any persistent fan settings changed during testing in the manufacturer app. Do not remove the HomeKit bridge merely to troubleshoot a connection.
