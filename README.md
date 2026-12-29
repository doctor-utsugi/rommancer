<p align="center"><img src="docs/logo.png" alt="Rommancer" width="200" /></p>

# Rommancer

Multi-user ROM collection manager: games and roms from DATs (No-Intro, Redump, FBNeo, hacks), checksum verification,
shareable lists, copying to consoles, romhack patches and synced saves between devices.

## Install

Rommancer installs with one command on Linux, macOS and Windows. It runs in containers, with Podman (recommended) or
Docker, so you don't need git, Node or MySQL.

- [Linux](docs/install.md#linux)
- [macOS](docs/install.md#macos)
- [Windows](docs/install.md#windows)

On Linux you need Podman 4 or newer (`sudo apt install podman curl` on Debian 12 or Ubuntu 24.04; Ubuntu 22.04 only has
Podman 3.4). Run this as your normal user, not as root:

```bash
curl -fsSL https://github.com/doctor-utsugi/rommancer/releases/latest/download/get.sh | sh
```

It downloads Rommancer ready-made, starts it and shows the address to open (http://your-ip:8096 by default), where
the browser asks for the database, your account and the folder with your roms. The command may ask for your sudo password
once, so Rommancer keeps running after you log out.
The [install guide](docs/install.md) has the step-by-step commands, how to start, stop and update it, and the
unattended install.

More: [using Rommancer](docs/usage.md) · [development](docs/development.md).

## Docs

[Save sync](docs/sync.md) · [Journeys](docs/journeys.md) · [Storage](docs/storage.md) ·
[Console settings](docs/device-config.md) · [Lists](docs/lists.md)
