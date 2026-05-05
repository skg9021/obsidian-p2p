# Getting Started with Obsidian P2P Sync

Follow these steps to set up peer-to-peer synchronization across your devices.

## Step 1: Install the Plugin
1. Open Obsidian **Settings > Community plugins**.
2. Browse or install the **Obsidian P2P Sync** plugin.
3. Enable the plugin.

## Step 2: Basic Configuration
On your **Primary Device** (e.g., your Desktop):
1. Go to **Settings > P2P Sync**.
2. Enter a **Secret Key**. Make it strong and unique (e.g., a long phrase).
3. Set a **Device Name** (e.g., "Main Desktop").
4. Enable **Local Network Sync**.

## Step 3: Link a Second Device
On your **Secondary Device** (e.g., your Phone or Laptop):
1. Install and enable the plugin.
2. Go to **Settings > P2P Sync**.
3. Enter the **EXACT SAME Secret Key** as your primary device.
4. Enable **Local Network Sync**.
5. Wait a few seconds. You should see a notification that a peer has connected.

## Step 4: Verify Synchronization
1. Create a new note on one device.
2. Observe it appearing nearly instantly on the other device.
3. Check the **P2P Sync Health** view (ribbon icon) to see active transfers.

## Step 5: (Optional) Internet Sync
If you want to sync when not on the same Wi-Fi:
1. Enable **MQTT Discovery** on both devices.
2. For better reliability when devices are rarely online at the same time, set up a [Mailbox Backend](./CONFIGURATION.md#mailbox-backends-offline-catch-up).

## Step 6: (Optional) Backups
For peace of mind, configure [S3 Storage](./CONFIGURATION.md#storage--backup) to keep durable snapshots of your vault.

---

### Troubleshooting
- **No connection?** Ensure both devices have the same Secret Key and are on the same Wi-Fi if using Local Sync.
- **Firewall?** Some corporate Wi-Fi networks block WebRTC. Use a mobile hotspot or a VPN to test.
