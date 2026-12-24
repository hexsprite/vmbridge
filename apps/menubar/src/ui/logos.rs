//! Provider and agent logos, the same files the dashboard shows.

use rune::{Image, ImageCache};

macro_rules! logos {
    ($($name:literal => $file:literal),* $(,)?) => {
        &[$(($name, include_bytes!(concat!("../../../web/src/assets/", $file)) as &[u8])),*]
    };
}

const FILES: &[(&str, &[u8])] = logos! {
    "agent37" => "providers/agent37.svg",
    "aws" => "providers/aws.svg",
    "bead" => "providers/bead.svg",
    "boat" => "providers/boat.svg",
    "boxd" => "providers/boxd.svg",
    "computesdk" => "providers/computesdk.svg",
    "cubicle" => "providers/cubicle.svg",
    "daytona" => "providers/daytona.png",
    "docker" => "providers/docker.svg",
    "e2b" => "providers/e2b.png",
    "freestyle" => "providers/freestyle.png",
    "instabox" => "providers/instabox.svg",
    "microsandbox" => "providers/microsandbox.svg",
    "railway" => "providers/railway.svg",
    "ssh" => "providers/ssh.svg",
    "superserve" => "providers/superserve.svg",
    "vast" => "providers/vast.svg",
    "claude" => "agents/claude.svg",
    "codex" => "agents/codex.svg",
    "opencode" => "agents/opencode.svg",
    "t3code" => "agents/t3code.png",
};

pub fn all() -> impl Iterator<Item = (&'static str, &'static [u8])> {
    FILES.iter().copied()
}

/// Rasterized once, for the largest size it is drawn at on a Retina display.
pub fn load(images: &ImageCache, bytes: &'static [u8]) -> Image {
    const SIZE: f32 = 36.0;
    if bytes.starts_with(b"\x89PNG") { images.load_scaled(bytes, SIZE, 2.0) } else { images.svg(bytes, SIZE, 2.0) }
}

/// The tile each logo sits on in the dashboard, and how far in, as a share of the tile.
pub fn tile(name: &str) -> (u32, f32) {
    match name {
        "agent37" => (0xffffff, 0.12),
        "aws" => (0x232f3e, 0.14),
        "bead" => (0xffffff, 0.0),
        "boat" | "freestyle" => (0xffffff, 0.18),
        "boxd" => (0x000000, 0.24),
        "cubicle" => (0x000000, 0.08),
        "codex" => (0x000000, 0.18),
        "docker" => (0x1d63ed, 0.14),
        "microsandbox" => (0x111113, 0.12),
        "railway" => (0x13111c, 0.2),
        "ssh" => (0x18181b, 0.2),
        "superserve" => (0x141414, 0.0),
        "vast" => (0x000000, 0.22),
        "claude" => (0x262624, 0.2),
        _ => (0x000000, 0.0),
    }
}
