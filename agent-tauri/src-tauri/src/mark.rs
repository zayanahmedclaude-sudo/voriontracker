//! The HourKeepr hourglass mark, drawn at runtime for the tray and the
//! window's taskbar button. Geometry is the brand kit's 64-unit mark
//! (01 Logos/hourkeepr-mark.svg, 02 App icons/tray-*.svg): two round-capped
//! stems and two glasses meeting at the waist. The lower glass is the status
//! light: Daylight while recording, amber on break, grey when offline.
//!
//! Drawing it here (instead of shipping the kit's PNGs) lets the tray follow
//! a light Windows taskbar, where the kit's Cloud-white strokes would vanish:
//! the strokes then use the kit's Day-theme ink and status colours.

/// What the lower glass shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MarkState {
    /// Checked in: time is being recorded (also idle and offline-but-saving).
    Recording,
    /// On break, or paused because the screen is locked.
    Break,
    /// Not checked in, signed out, or not recording.
    Offline,
}

type Rgb = [u8; 3];

/// Brand kit colours (03 Colours/colors.css).
mod color {
    use super::Rgb;
    pub const NIGHT: Rgb = [0x0C, 0x0F, 0x14];
    pub const CLOUD: Rgb = [0xF1, 0xF3, 0xF6]; // --ink (dark)
    pub const DAY_INK: Rgb = [0x12, 0x15, 0x1B]; // --ink (light)
    pub const DAYLIGHT: Rgb = [0xD4, 0xF6, 0x5A];
    pub const DEEP_DAYLIGHT: Rgb = [0x4B, 0x63, 0x00]; // daylight on light grounds
    pub const WARNING_DARK: Rgb = [0xFF, 0xC6, 0x5C];
    pub const WARNING_LIGHT: Rgb = [0x86, 0x57, 0x00];
    pub const SUBTLE_DARK: Rgb = [0x8A, 0x93, 0xA5]; // --ink-subtle (dark)
    pub const SUBTLE_LIGHT: Rgb = [0x5C, 0x64, 0x75]; // --ink-subtle (light)
}

/// (frame = stems + upper glass, lower glass) colours for a state on a
/// dark or light ground.
fn palette(state: MarkState, light_ground: bool) -> (Rgb, Rgb) {
    use color::*;
    match (state, light_ground) {
        (MarkState::Recording, false) => (CLOUD, DAYLIGHT),
        (MarkState::Recording, true) => (DAY_INK, DEEP_DAYLIGHT),
        (MarkState::Break, false) => (CLOUD, WARNING_DARK),
        (MarkState::Break, true) => (DAY_INK, WARNING_LIGHT),
        (MarkState::Offline, false) => (SUBTLE_DARK, SUBTLE_DARK),
        (MarkState::Offline, true) => (SUBTLE_LIGHT, SUBTLE_LIGHT),
    }
}

#[derive(Clone, Copy)]
struct V(f32, f32);

fn sub(a: V, b: V) -> V { V(a.0 - b.0, a.1 - b.1) }
fn dot(a: V, b: V) -> f32 { a.0 * b.0 + a.1 * b.1 }
fn cross(a: V, b: V) -> f32 { a.0 * b.1 - a.1 * b.0 }

fn dist_segment(p: V, a: V, b: V) -> f32 {
    let (pa, ba) = (sub(p, a), sub(b, a));
    let h = (dot(pa, ba) / dot(ba, ba)).clamp(0.0, 1.0);
    let d = V(pa.0 - ba.0 * h, pa.1 - ba.1 * h);
    dot(d, d).sqrt()
}

/// Signed distance to a triangle (negative inside).
fn sd_triangle(p: V, a: V, b: V, c: V) -> f32 {
    let d = dist_segment(p, a, b).min(dist_segment(p, b, c)).min(dist_segment(p, c, a));
    let (s1, s2, s3) = (cross(sub(b, a), sub(p, a)), cross(sub(c, b), sub(p, b)), cross(sub(a, c), sub(p, c)));
    let inside = (s1 >= 0.0 && s2 >= 0.0 && s3 >= 0.0) || (s1 <= 0.0 && s2 <= 0.0 && s3 <= 0.0);
    if inside { -d } else { d }
}

/// Which part of the mark covers point `p` (64-unit mark space).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Part { None, Frame, Lower }

fn part_at(p: V, stem_radius: f32) -> Part {
    // Glasses: triangles with a 4-unit round stroke (2 units outside).
    if sd_triangle(p, V(20.0, 50.0), V(44.0, 50.0), V(32.0, 34.0)) <= 2.0 { return Part::Lower; }
    if sd_triangle(p, V(20.0, 14.0), V(44.0, 14.0), V(32.0, 30.0)) <= 2.0 { return Part::Frame; }
    let stem = dist_segment(p, V(10.0, 10.0), V(10.0, 54.0)).min(dist_segment(p, V(54.0, 10.0), V(54.0, 54.0)));
    if stem <= stem_radius { Part::Frame } else { Part::None }
}

/// Inside the app-icon tile (rounded square, radius 228/1024 of the side).
fn in_tile(p: V) -> bool {
    let r = 64.0 * 228.0 / 1024.0;
    let q = V((p.0 - 32.0).abs() - (32.0 - r), (p.1 - 32.0).abs() - (32.0 - r));
    let outside = V(q.0.max(0.0), q.1.max(0.0));
    dot(outside, outside).sqrt() + q.0.max(q.1).min(0.0) <= r
}

/// Renders the mark as straight-alpha RGBA, `size` x `size` pixels.
///
/// * `tile = false`: the bare tray mark (transparent background), coloured
///   for the taskbar ground (`light_ground`).
/// * `tile = true`: the app icon's Night tile with the mark inset as in
///   02 App icons/hourkeepr-app-icon.svg; always dark-ground colours.
pub fn render(size: u32, state: MarkState, light_ground: bool, tile: bool) -> Vec<u8> {
    const SS: u32 = 4; // 4x4 supersampling for antialiasing
    let light = light_ground && !tile;
    let (frame, lower) = palette(state, light);
    // Tray strokes are 10 units wide (tray-*.svg); the logo mark uses 9.
    let stem_radius = if tile { 4.5 } else { 5.0 };
    let scale = 64.0 / size as f32;
    let mut out = vec![0u8; (size * size * 4) as usize];
    for y in 0..size {
        for x in 0..size {
            let (mut r, mut g, mut b, mut a) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
            for sy in 0..SS {
                for sx in 0..SS {
                    let p = V((x as f32 + (sx as f32 + 0.5) / SS as f32) * scale, (y as f32 + (sy as f32 + 0.5) / SS as f32) * scale);
                    let rgb = if tile {
                        if !in_tile(p) { continue; }
                        // Mark at 640/1024 of the tile, offset 192/1024.
                        let m = V((p.0 - 12.0) / 0.625, (p.1 - 12.0) / 0.625);
                        match part_at(m, stem_radius) { Part::Lower => lower, Part::Frame => frame, Part::None => color::NIGHT }
                    } else {
                        match part_at(p, stem_radius) { Part::Lower => lower, Part::Frame => frame, Part::None => continue }
                    };
                    r += rgb[0] as f32; g += rgb[1] as f32; b += rgb[2] as f32; a += 1.0;
                }
            }
            if a == 0.0 { continue; }
            let i = ((y * size + x) * 4) as usize;
            out[i] = (r / a).round() as u8;
            out[i + 1] = (g / a).round() as u8;
            out[i + 2] = (b / a).round() as u8;
            out[i + 3] = (a / (SS * SS) as f32 * 255.0).round() as u8;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn px(img: &[u8], size: u32, x: u32, y: u32) -> [u8; 4] {
        let i = ((y * size + x) * 4) as usize;
        [img[i], img[i + 1], img[i + 2], img[i + 3]]
    }
    /// Pixel at mark coordinates (64-unit space).
    fn at(img: &[u8], size: u32, mx: f32, my: f32) -> [u8; 4] {
        let s = size as f32 / 64.0;
        px(img, size, (mx * s) as u32, (my * s) as u32)
    }

    #[test]
    fn lower_glass_is_the_status_light() {
        let rec = render(64, MarkState::Recording, false, false);
        assert_eq!(at(&rec, 64, 32.0, 46.0), [0xD4, 0xF6, 0x5A, 255]);
        assert_eq!(at(&rec, 64, 32.0, 18.0), [0xF1, 0xF3, 0xF6, 255]); // upper glass
        assert_eq!(at(&rec, 64, 10.0, 32.0), [0xF1, 0xF3, 0xF6, 255]); // stem
        let brk = render(64, MarkState::Break, false, false);
        assert_eq!(at(&brk, 64, 32.0, 46.0), [0xFF, 0xC6, 0x5C, 255]);
        let off = render(64, MarkState::Offline, false, false);
        assert_eq!(at(&off, 64, 32.0, 46.0), [0x8A, 0x93, 0xA5, 255]);
        assert_eq!(at(&off, 64, 32.0, 18.0), [0x8A, 0x93, 0xA5, 255]);
    }

    #[test]
    fn light_taskbar_uses_day_colours() {
        let rec = render(64, MarkState::Recording, true, false);
        assert_eq!(at(&rec, 64, 32.0, 46.0), [0x4B, 0x63, 0x00, 255]);
        assert_eq!(at(&rec, 64, 10.0, 32.0), [0x12, 0x15, 0x1B, 255]);
    }

    #[test]
    fn background_is_transparent_and_tile_is_night() {
        let rec = render(32, MarkState::Recording, false, false);
        assert_eq!(px(&rec, 32, 0, 0)[3], 0);
        assert_eq!(at(&rec, 32, 22.0, 32.0)[3], 0); // gap between a stem and the waist
        let tile = render(64, MarkState::Break, true, true);
        assert_eq!(px(&tile, 64, 0, 0)[3], 0); // rounded corner
        assert_eq!(px(&tile, 64, 4, 32), [0x0C, 0x0F, 0x14, 255]);
        // Tile ignores the light-ground flag and keeps the status colour.
        assert_eq!(at(&tile, 64, 12.0 + 32.0 * 0.625, 12.0 + 46.0 * 0.625), [0xFF, 0xC6, 0x5C, 255]);
    }

    #[test]
    fn edges_are_antialiased() {
        let rec = render(32, MarkState::Recording, false, false);
        let partial = rec.chunks(4).filter(|p| p[3] > 0 && p[3] < 255).count();
        assert!(partial > 10, "expected antialiased edge pixels, got {partial}");
    }
}
