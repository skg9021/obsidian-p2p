# Obsidian Plugin P2P

A peer-to-peer synchronization plugin for [Obsidian](https://obsidian.md) using Yjs CRDTs. Supports real-time local network and internet sync, with optional cloud backends for offline catch-up.

## Usage

1. Install the plugin in Obsidian.
2. Open **Settings > P2P Sync** and configure your device name and secret key.
3. Enable **Local Network Sync** (for same Wi-Fi) or **MQTT Discovery** (for internet sync).
4. Optionally configure a **Mailbox Backend** (Firebase or Upstash Redis) for offline catch-up sync.
5. Optionally configure **S3 Storage** for durable snapshots and binary asset storage.

---

## Mailbox Backend Setup

The Mailbox Backend stores batched CRDT deltas so peers can catch up after being offline. You can choose **one** backend: Firebase or Upstash Redis.

### Option A: Firebase Setup

1. Go to the [Firebase Console](https://console.firebase.google.com/) and sign in with your Google account.
2. Click **Create a project** (or **Add project**). Name it (e.g., `obsidian-p2p-sync`). Disable Google Analytics.
3. Click the **Web** icon (`</>`) to add a Firebase app. Register it with a nickname.
4. Copy the `firebaseConfig` values: `apiKey`, `authDomain`, `projectId`, `appId`.
5. Go to **Build > Realtime Database** → **Create Database** → Start in **Test mode**.
6. Go to **Build > Authentication** → **Get Started** → Enable the **Anonymous** sign-in provider.
7. In Obsidian, set **Mailbox Backend** to `Firebase` and paste the credentials.

### Option B: Upstash Redis Setup (Free, No Credit Card)

1. Go to [Upstash Console](https://console.upstash.com/) and create a free account (no credit card required).
2. Click **Create Database**. Choose a name (e.g., `obsidian-sync`) and select a region close to you.
3. On the database details page, copy:
   - **REST URL** (e.g., `https://xyz-abc.upstash.io`)
   - **REST Token** (click "Show" to reveal)
4. In Obsidian, set **Mailbox Backend** to `Upstash Redis` and paste the URL and Token.

---

## S3 Storage Setup (Optional)

S3-compatible storage is used for durable full-state snapshots and binary asset storage.

1. Create a bucket on any S3-compatible provider (e.g., [Backblaze B2](https://www.backblaze.com/b2/), AWS S3, MinIO).
2. Create an Application Key with read/write access to the bucket.
3. In Obsidian, enable **S3 Sync** and enter your Endpoint URL, Region, Access Key, Secret Key, and Bucket Name.

---

## Settings Reference

| Setting | Description |
|---|---|
| **Device Name** | Unique name for this device in the P2P network |
| **Secret Key** | Shared encryption key (must match on all devices) |
| **User Color** | Color used for your live cursor |
| **Enable Local Network Sync** | Discover and sync with devices on the same Wi-Fi |
| **Force Server Mode** | (Desktop only) Force this device to act as the LAN server |
| **Enable MQTT Discovery** | Connect via an MQTT broker for internet-based sync |
| **Mailbox Backend** | Choose `None`, `Firebase`, or `Upstash Redis` for offline catch-up |
| **Enable S3 Sync** | Enable durable snapshot storage on S3-compatible backend |
| **Trash Retention (Days)** | Days before soft-deleted files are permanently removed |
| **Snapshot Interval (Min)** | How often the Leader uploads full state to S3 |

---

## Troubleshooting & Diagnostics
 
### Sync Dashboard
Open the **P2P Sync Health** view (available in the ribbon or command palette) to:
- Monitor **Active Transfers** with live progress bars.
- See all **Connected Peers** and their connection source (LAN/Internet).
- Resolve **Divergent Path Conflicts** which are automatically highlighted.

### Master Reset
If the sync engine enters an inconsistent state, use the command:
`P2P: RESET Sync Engine (Master Clean Slate)`
*Note: This wipes IndexedDB and CRDT history but strictly preserves your local vault files.*

## Development
 
1. `npm install`
2. `npm run dev` to start watching for changes
3. `npm run build` to build for production
## Improvements

### Local Mode

1. Fix restart server to make sure server can be restarted, in case there are any issues.
2. If server/host is not up and IP is added on client, client keep on retrying at a constant frequency, there should be exponential backoff.
3. There should be find server option for client, to try connecting to host/server. This is useful specifically if client goes in exponential backoff.

### Networking
1. **MQTT as Signal-Only**: Refactor MQTT strategy to act solely as a signaling layer (discovery/signaling) for WebRTC, moving all binary and CRDT data transfer to direct P2P connections or dedicated relays where possible.