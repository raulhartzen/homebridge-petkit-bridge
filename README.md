<p align="center">
  <img width="100" height="100" alt="homebridge-petkit-bridge logo" src="https://github.com/user-attachments/assets/db61f56a-2020-48fa-8cf3-f302b29ddd98" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/homebridge-petkit-bridge"><img src="https://img.shields.io/npm/v/homebridge-petkit-bridge?label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/homebridge-petkit-bridge"><img src="https://img.shields.io/npm/dm/homebridge-petkit-bridge" alt="npm downloads"></a>
  <img src="https://img.shields.io/badge/works%20with-Homebridge-6f42c1" alt="Works with Homebridge">
  <img src="https://img.shields.io/badge/Apple-HomeKit-0b84fe" alt="Apple HomeKit">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="MIT License">
</p>

# homebridge-petkit-bridge

Homebridge plugin for [petkit-bridge](https://github.com/raulhartzen/petkit-bridge): brings PetKit feeders, litter boxes and water fountains into Apple HomeKit. Accessories are discovered and created automatically.

> Field-tested on real hardware: Yumshare Solo (d4h, single hopper) feeders, a Puramax 2 litter box and Eversweet Max fountains. Native cameras are experimental. Open an issue if something misbehaves with your devices.

<p align="center">
  <a href="https://github.com/raulhartzen/petkit-bridge">
    <img width="461" height="144" alt="Powered by petkit-bridge" src="https://github.com/user-attachments/assets/376d06b4-89f5-45a9-b70c-659b96542db4" />
  </a>
</p>

## How it works

This plugin does **not** talk to the PetKit cloud. It talks to your local [petkit-bridge](https://github.com/raulhartzen/petkit-bridge) instance, which handles the cloud session (including automatic re-login when it expires). Run the bridge first; then this plugin discovers your devices through it and exposes them as HomeKit accessories:

- **Feeders** → a momentary "Feed" switch (turn on to dispense; usable in automations and Siri)
- **Litter boxes** → a momentary "Clean" switch plus a stateful "Maintenance" switch kept in sync with the real device state
- **Fountains** → a Leak Sensor (fires when water is low) and a Battery service (level + low-battery alert)
- **Pets** → a Motion Sensor per pet that fires when that pet uses the litter box (visit weight in the log) or when a feeder attributes a meal to it. Use it for automations like "notify me when the cat uses the litter box"
- **Meals** → a "Meal" Motion Sensor on each feeder, fired when an eating session is detected
- **Cameras** (experimental, off by default) → camera-equipped devices as native HomeKit cameras: live view in the Home app, streams auto-registered on go2rtc

Unsupported device types are skipped with a log line. Open an issue with your device's raw dump to add support.

## Requirements

- A running [petkit-bridge](https://github.com/raulhartzen/petkit-bridge) instance on your network (prebuilt Docker images are available, see its Quick start). Version 1.6.0 or later is recommended: older versions lack dual-hopper support and version reporting
- Homebridge >= 1.6, Node.js >= 18

## Installation

From the Homebridge UI, search for `homebridge-petkit-bridge`, or:

```bash
npm install -g homebridge-petkit-bridge
```

Then open the plugin settings. If the bridge runs on the same machine as Homebridge (default port 8787), the plugin finds it and fills in the URL by itself. Add the token and press **Test connection**: it contacts the bridge and lists the devices it found, so you know the two are talking before you save. If no bridge is found, the settings screen shows the commands to install one.

## Configuration

Via the Homebridge UI (recommended), or manually in `config.json`:

```json
{
  "platforms": [
    {
      "platform": "PetkitBridge",
      "name": "PetKit Bridge",
      "bridgeUrl": "http://192.168.1.10:8787",
      "token": "YOUR_BRIDGE_TOKEN",
      "pollInterval": 60,
      "feedAmount": 10
    }
  ]
}
```

| Option | Default | Description |
|---|---|---|
| `bridgeUrl` | *(required)* | Base URL of your petkit-bridge instance |
| `token` | *(required)* | The `BRIDGE_TOKEN` from your bridge's `.env` |
| `pollInterval` | `60` | Seconds between bridge polls (device state, pet and meal events), min 15 |
| `feedAmount` | `10` | Amount dispensed by the Feed switch on single-hopper feeders (model-specific: e.g. d4h accepts 10, 20, 30, 40 or 50) |
| `feedAmountHopper1` | `1` | Dual-hopper feeders only (d4s, d4sh): amount dispensed from hopper 1, `0` to skip it (these models accept 1 to 10). Requires petkit-bridge 1.6.0+ |
| `feedAmountHopper2` | `0` | Dual-hopper feeders only (d4s, d4sh): amount dispensed from hopper 2, `0` to skip it (these models accept 1 to 10). Requires petkit-bridge 1.6.0+ |
| `scoopWait` | *(bridge default)* | Seconds before the bridge ends a scoop cycle (~50s default) |
| `feedName` | `Feed` | Display name of the feeder switch, as shown in the Home app and used by Siri (e.g. `Eroga cibo`) |
| `cleanName` | `Clean` | Display name of the litter cleaning switch (e.g. `Pulisci lettiera`) |
| `maintenanceName` | `Maintenance` | Display name of the litter maintenance switch (e.g. `Manutenzione`) |
| `enableFeedAll` | `true` | Adds a single switch that dispenses on **all** single-hopper feeders at once (dual-hopper models are skipped; created only when 2+ such feeders are discovered, with petkit-bridge 1.6.0+ telling the two kinds apart) |
| `feedAllName` | `Feed All` | Display name of the Feed All switch (e.g. `Eroga a tutti`) |
| `enablePetSensors` | `true` | Motion Sensor per pet, fired on litter-box visits (weight logged) and on meals a feeder attributes to the pet, for notifications and automations |
| `enableMealSensors` | `true` | Motion Sensor on each feeder, fired when an eating session is detected |
| `mealSensorName` | `Meal` | Display name of the meal sensor (e.g. `Pasto`) |
| `motionResetSeconds` | `30` | How long activity/meal sensors stay triggered |
| `enableCameras` | `false` | **Experimental.** Native HomeKit cameras for camera-equipped devices. Requires go2rtc + ffmpeg on the Homebridge host; streams auto-registered, each camera pairs individually |
| `go2rtcUrl` | `http://127.0.0.1:1984` | go2rtc API base URL (RTSP assumed on the same host, port 8554) |
| `cameraVcodec` | `copy` | ffmpeg video codec (`copy` = H.264 passthrough; `libx264` to transcode) |
| `cameraAudio` | `off` | **Experimental.** `aac` (AAC-ELD) or `opus` adds the device's audio to the live view. Requires petkit-bridge 1.4.0+ |
| `ffmpegPath` | `ffmpeg` | Path to ffmpeg if not on PATH |

> **Where do I find my token?** It is the `BRIDGE_TOKEN` value you set when you deployed [petkit-bridge](https://github.com/raulhartzen/petkit-bridge), however you provided its environment variables. With the standard docker-compose setup that's the `.env` file next to the compose file, so on the machine running the bridge: `grep BRIDGE_TOKEN .env`. If you deployed differently (plain environment variables, another orchestrator), check wherever you defined them.

## License

MIT
