//! Local silk support-point detection over an already cached JPEG thumbnail.
//! Pure pixel work only: no capture, I/O, network or platform calls.

use super::Bounds;

const MAX_ANCHORS: usize = 96;
const MAX_PIXELS: u64 = 4_000_000;
const EDGE_CONTRAST: i32 = 48;
const HORIZONTAL_GRADIENT: u8 = 1;
const VERTICAL_GRADIENT: u8 = 2;
const MIN_SIDE: i64 = 10;
const MAX_SIDE: i64 = 120;
const WIDE_MAX_WIDTH: i64 = 320;
const WIDE_MAX_HEIGHT: i64 = 64;
const WIDE_MAX_AREA: i64 = 16_000;
const MAX_ASPECT: i64 = 12;
const MIN_COMPONENT: u32 = 35;
const MIN_DENSITY_PERCENT: i64 = 5;
const FILL_DELTA: u8 = 42;
const CHROMA_DELTA: u8 = 34;
const MIN_CHROMA_PERCENT: i64 = 12;
const COMPACT_MIN_SIDE: i64 = 24;
const COMPACT_SOLID_PERCENT: i64 = 30;
const NORMAL_FRAME_PERCENT: usize = 35;
const WIDE_FRAME_PERCENT: usize = 45;

#[derive(Clone, Copy)]
struct Candidate {
    min_x: usize,
    max_x: usize,
    min_y: usize,
    max_y: usize,
}

impl Candidate {
    fn width(self) -> i64 {
        (self.max_x - self.min_x + 1) as i64
    }

    fn height(self) -> i64 {
        (self.max_y - self.min_y + 1) as i64
    }

    fn area(self) -> i64 {
        self.width() * self.height()
    }
}

pub(super) fn detect(jpeg: &[u8], bounds: Bounds) -> Vec<[i32; 2]> {
    if jpeg.is_empty() || bounds.width <= 0 || bounds.height <= 0 {
        return Vec::new();
    }
    let Ok(decoded) = image::load_from_memory_with_format(jpeg, image::ImageFormat::Jpeg) else {
        return Vec::new();
    };
    let rgb = decoded.to_rgb8();
    let (width, height) = rgb.dimensions();
    detect_rgb(rgb.as_raw(), width, height, bounds)
}

fn detect_rgb(rgb: &[u8], width: u32, height: u32, bounds: Bounds) -> Vec<[i32; 2]> {
    if width < 4 || height < 4 || bounds.width <= 0 || bounds.height <= 0 {
        return Vec::new();
    }
    let Some(total64) = u64::from(width).checked_mul(u64::from(height)) else {
        return Vec::new();
    };
    if total64 == 0 || total64 > MAX_PIXELS {
        return Vec::new();
    }
    let total = total64 as usize;
    if rgb.len() != total * 3 {
        return Vec::new();
    }
    let (w, h) = (width as usize, height as usize);

    let mut edges = vec![0u8; total];
    for y in 1..h - 1 {
        for x in 1..w - 1 {
            let i = (y * w + x) * 3;
            let left = i - 3;
            let right = i + 3;
            let up = i - w * 3;
            let down = i + w * 3;
            let mut mask = 0u8;
            for channel in 0..3 {
                let horizontal =
                    (i32::from(rgb[left + channel]) - i32::from(rgb[right + channel])).abs();
                let vertical =
                    (i32::from(rgb[up + channel]) - i32::from(rgb[down + channel])).abs();
                if horizontal >= EDGE_CONTRAST {
                    mask |= HORIZONTAL_GRADIENT;
                }
                if vertical >= EDGE_CONTRAST {
                    mask |= VERTICAL_GRADIENT;
                }
            }
            edges[y * w + x] = mask;
        }
    }

    let mut expanded = vec![0u8; total];
    for y in 1..h - 1 {
        for x in 1..w - 1 {
            if edges[y * w + x] == 0 {
                continue;
            }
            for yy in y - 1..=y + 1 {
                let row = yy * w;
                for xx in x - 1..=x + 1 {
                    expanded[row + xx] = 1;
                }
            }
        }
    }

    let mut visited = vec![0u8; total];
    let mut queue: Vec<u32> = Vec::with_capacity(256);
    let mut picked: Vec<Candidate> = Vec::with_capacity(MAX_ANCHORS);

    for y in 1..h - 1 {
        for x in 1..w - 1 {
            let start = y * w + x;
            if expanded[start] == 0 || visited[start] != 0 {
                continue;
            }
            visited[start] = 1;
            queue.clear();
            queue.push(start as u32);
            let mut head = 0usize;
            let mut n = 0u32;
            let mut edge_count = 0u32;
            let (mut min_x, mut max_x, mut min_y, mut max_y) = (x, x, y, y);

            while head < queue.len() {
                let p = queue[head] as usize;
                head += 1;
                let py = p / w;
                let px = p - py * w;
                min_x = min_x.min(px);
                max_x = max_x.max(px);
                min_y = min_y.min(py);
                max_y = max_y.max(py);
                n = n.saturating_add(1);
                edge_count = edge_count.saturating_add(u32::from(edges[p] != 0));

                if px > 0 {
                    let q = p - 1;
                    if expanded[q] != 0 && visited[q] == 0 {
                        visited[q] = 1;
                        queue.push(q as u32);
                    }
                }
                if px + 1 < w {
                    let q = p + 1;
                    if expanded[q] != 0 && visited[q] == 0 {
                        visited[q] = 1;
                        queue.push(q as u32);
                    }
                }
                if py > 0 {
                    let q = p - w;
                    if expanded[q] != 0 && visited[q] == 0 {
                        visited[q] = 1;
                        queue.push(q as u32);
                    }
                }
                if py + 1 < h {
                    let q = p + w;
                    if expanded[q] != 0 && visited[q] == 0 {
                        visited[q] = 1;
                        queue.push(q as u32);
                    }
                }
            }

            let candidate = Candidate {
                min_x,
                max_x,
                min_y,
                max_y,
            };
            let bw = candidate.width();
            let bh = candidate.height();
            let area = candidate.area();

            if n < MIN_COMPONENT
                || bw < MIN_SIDE
                || bh < MIN_SIDE
                || bw * 2 < bh
                || bw > bh * MAX_ASPECT
            {
                continue;
            }
            let wide = bw > bh * 2;
            if wide {
                if bh > WIDE_MAX_HEIGHT || bw > WIDE_MAX_WIDTH || area > WIDE_MAX_AREA {
                    continue;
                }
            } else if bw > MAX_SIDE || bh > MAX_SIDE {
                continue;
            }
            if i64::from(edge_count) * 100 < area * MIN_DENSITY_PERCENT {
                continue;
            }

            let bg = background(rgb, w, h, &candidate);
            let mut fill = 0i64;
            let mut colored = 0i64;
            for py in candidate.min_y..=candidate.max_y {
                for px in candidate.min_x..=candidate.max_x {
                    let i = (py * w + px) * 3;
                    let r = rgb[i];
                    let g = rgb[i + 1];
                    let b = rgb[i + 2];
                    let diff = r
                        .abs_diff(bg[0])
                        .max(g.abs_diff(bg[1]))
                        .max(b.abs_diff(bg[2]));
                    if diff >= FILL_DELTA {
                        fill += 1;
                        if r.max(g).max(b) - r.min(g).min(b) >= CHROMA_DELTA {
                            colored += 1;
                        }
                    }
                }
            }

            let colored_ok = colored * 100 >= area * MIN_CHROMA_PERCENT;
            let compact_shape =
                bw.min(bh) >= COMPACT_MIN_SIDE && bw * 100 >= bh * 72 && bw * 100 <= bh * 142;
            let framed = frame_percent(&edges, w, &candidate)
                >= if wide {
                    WIDE_FRAME_PERCENT
                } else {
                    NORMAL_FRAME_PERCENT
                };
            let compact_ok =
                compact_shape && (framed || fill * 100 >= area * COMPACT_SOLID_PERCENT);
            let accepted = if wide {
                framed
            } else {
                colored_ok || framed || compact_ok
            };
            if !accepted {
                continue;
            }
            consider(&mut picked, candidate);
        }
    }

    let mut points = Vec::with_capacity(picked.len());
    for candidate in &picked {
        if let Some(point) = map_anchor(bounds, width, height, candidate) {
            points.push(point);
        }
    }
    points.sort_unstable_by_key(|p| (p[1], p[0]));
    points
}

fn background(rgb: &[u8], w: usize, h: usize, c: &Candidate) -> [u8; 3] {
    let mid_x = ((c.min_x + c.max_x + 1) / 2).min(w - 1);
    let mid_y = ((c.min_y + c.max_y) / 2).min(h - 1);
    let xs = [c.min_x.saturating_sub(2), mid_x, (c.max_x + 2).min(w - 1)];
    let ys = [c.min_y.saturating_sub(2), (c.max_y + 2).min(h - 1)];
    let sides = [c.min_x.saturating_sub(2), (c.max_x + 2).min(w - 1)];
    let mut r = [0u8; 8];
    let mut g = [0u8; 8];
    let mut b = [0u8; 8];
    let mut count = 0usize;

    for y in ys {
        for x in xs {
            let i = (y * w + x) * 3;
            r[count] = rgb[i];
            g[count] = rgb[i + 1];
            b[count] = rgb[i + 2];
            count += 1;
        }
    }
    for x in sides {
        let i = (mid_y * w + x) * 3;
        r[count] = rgb[i];
        g[count] = rgb[i + 1];
        b[count] = rgb[i + 2];
        count += 1;
    }

    r.sort_unstable();
    g.sort_unstable();
    b.sort_unstable();
    [r[count / 2], g[count / 2], b[count / 2]]
}

fn longest_run<I: Iterator<Item = bool>>(flags: I) -> usize {
    let mut best = 0usize;
    let mut current = 0usize;
    for hit in flags {
        if hit {
            current += 1;
            best = best.max(current);
        } else {
            current = 0;
        }
    }
    best
}

fn frame_percent(edges: &[u8], w: usize, c: &Candidate) -> usize {
    let bw = c.max_x - c.min_x + 1;
    let bh = c.max_y - c.min_y + 1;
    let top_band = (c.min_y + 3).min(c.max_y);
    let bottom_band = c.max_y.saturating_sub(3).max(c.min_y);
    let left_band = (c.min_x + 3).min(c.max_x);
    let right_band = c.max_x.saturating_sub(3).max(c.min_x);

    let top = longest_run((c.min_x..=c.max_x).map(|x| {
        (c.min_y..=top_band).any(|y| edges[y * w + x] & VERTICAL_GRADIENT != 0)
    }));
    let bottom = longest_run((c.min_x..=c.max_x).map(|x| {
        (bottom_band..=c.max_y).any(|y| edges[y * w + x] & VERTICAL_GRADIENT != 0)
    }));
    let left = longest_run((c.min_y..=c.max_y).map(|y| {
        (c.min_x..=left_band).any(|x| edges[y * w + x] & HORIZONTAL_GRADIENT != 0)
    }));
    let right = longest_run((c.min_y..=c.max_y).map(|y| {
        (right_band..=c.max_x).any(|x| edges[y * w + x] & HORIZONTAL_GRADIENT != 0)
    }));

    [
        top * 100 / bw,
        bottom * 100 / bw,
        left * 100 / bh,
        right * 100 / bh,
    ]
    .into_iter()
    .min()
    .unwrap_or(0)
}

fn overlap(a: &Candidate, b: &Candidate) -> bool {
    let x0 = a.min_x.max(b.min_x);
    let x1 = a.max_x.min(b.max_x);
    if x0 > x1 {
        return false;
    }
    let y0 = a.min_y.max(b.min_y);
    let y1 = a.max_y.min(b.max_y);
    if y0 > y1 {
        return false;
    }
    let inter = ((x1 - x0 + 1) as i64) * ((y1 - y0 + 1) as i64);
    inter * 100 > a.area().min(b.area()) * 35
}

fn consider(picked: &mut Vec<Candidate>, candidate: Candidate) {
    let mut overlaps = false;
    let mut largest_overlap = 0i64;
    for old in picked.iter() {
        if overlap(old, &candidate) {
            overlaps = true;
            largest_overlap = largest_overlap.max(old.area());
        }
    }
    if overlaps {
        if candidate.area() > largest_overlap {
            picked.retain(|old| !overlap(old, &candidate));
            picked.push(candidate);
        }
        return;
    }
    if picked.len() < MAX_ANCHORS {
        picked.push(candidate);
        return;
    }
    let mut smallest = 0usize;
    for (index, old) in picked.iter().enumerate() {
        if old.area() < picked[smallest].area() {
            smallest = index;
        }
    }
    if candidate.area() > picked[smallest].area() {
        picked[smallest] = candidate;
    }
}

fn map_anchor(bounds: Bounds, width: u32, height: u32, c: &Candidate) -> Option<[i32; 2]> {
    if width == 0 || height == 0 || bounds.width <= 0 || bounds.height <= 0 {
        return None;
    }
    let left = i64::from(bounds.left);
    let top = i64::from(bounds.top);
    let right = left + i64::from(bounds.width) - 1;
    let bottom = top + i64::from(bounds.height) - 1;
    let cx2 = (c.min_x + c.max_x + 1) as i64;
    let cy2 = (c.min_y + c.max_y + 1) as i64;
    let x = left + cx2 * i64::from(bounds.width) / (2 * i64::from(width));
    let y = top + cy2 * i64::from(bounds.height) / (2 * i64::from(height));
    Some([clamp_i32(x, left, right), clamp_i32(y, top, bottom)])
}

fn clamp_i32(value: i64, low: i64, high: i64) -> i32 {
    value
        .clamp(low, high)
        .clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    fn filled(width: u32, height: u32, color: [u8; 3]) -> Vec<u8> {
        let mut data = Vec::with_capacity((width * height * 3) as usize);
        for _ in 0..width * height {
            data.extend_from_slice(&color);
        }
        data
    }

    fn paint(data: &mut [u8], width: u32, x: u32, y: u32, w: u32, h: u32, color: [u8; 3]) {
        for py in y..y + h {
            for px in x..x + w {
                let i = ((py * width + px) * 3) as usize;
                data[i..i + 3].copy_from_slice(&color);
            }
        }
    }

    fn paint_border(
        data: &mut [u8],
        width: u32,
        x: u32,
        y: u32,
        w: u32,
        h: u32,
        thickness: u32,
        color: [u8; 3],
    ) {
        paint(data, width, x, y, w, thickness, color);
        paint(data, width, x, y + h - thickness, w, thickness, color);
        paint(data, width, x, y, thickness, h, color);
        paint(data, width, x + w - thickness, y, thickness, h, color);
    }

    fn encode_jpeg(rgb: &[u8], width: u32, height: u32) -> Vec<u8> {
        use image::{codecs::jpeg::JpegEncoder, ExtendedColorType};
        let mut out = Vec::new();
        JpegEncoder::new_with_quality(&mut out, 90)
            .encode(rgb, width, height, ExtendedColorType::Rgb8)
            .expect("synthetic jpeg");
        out
    }

    #[test]
    fn finds_icon_button_and_monochrome_input() {
        let (w, h) = (320u32, 220u32);
        let mut rgb = filled(w, h, [235, 237, 240]);
        paint(&mut rgb, w, 20, 20, 40, 40, [240, 150, 40]);
        paint(&mut rgb, w, 80, 80, 100, 32, [55, 125, 215]);
        paint(&mut rgb, w, 100, 150, 140, 30, [250, 250, 250]);
        paint_border(&mut rgb, w, 100, 150, 140, 30, 2, [95, 100, 108]);
        let monitor = Bounds {
            left: 0,
            top: 0,
            width: w as i32,
            height: h as i32,
        };
        assert_eq!(
            detect_rgb(&rgb, w, h, monitor),
            vec![[40, 40], [130, 96], [170, 165]]
        );
    }

    #[test]
    fn rejects_empty_bad_tiny_and_flat_images() {
        let monitor = Bounds {
            left: -10,
            top: -20,
            width: 100,
            height: 50,
        };
        assert!(detect(&[], monitor).is_empty());
        assert!(detect(b"not a jpeg", monitor).is_empty());
        assert!(detect_rgb(&[], 0, 0, monitor).is_empty());
        let flat = filled(40, 30, [200, 200, 200]);
        assert!(detect_rgb(&flat, 40, 30, monitor).is_empty());
        let tiny = filled(9, 9, [250, 250, 250]);
        assert!(detect_rgb(&tiny, 9, 9, monitor).is_empty());
    }

    #[test]
    fn rejects_large_panel_thin_text_and_sparse_noise() {
        let (w, h) = (360u32, 240u32);
        let mut rgb = filled(w, h, [240, 242, 245]);
        paint(&mut rgb, w, 40, 30, 260, 140, [252, 252, 252]);
        paint_border(&mut rgb, w, 40, 30, 260, 140, 2, [62, 66, 72]);
        for i in 0..12u32 {
            paint(&mut rgb, w, 30 + i * 3, 190, 1, 19, [45, 48, 54]);
        }
        paint(&mut rgb, w, 20, 220, 180, 1, [45, 48, 54]);
        paint(&mut rgb, w, 300, 190, 1, 1, [240, 150, 40]);
        paint(&mut rgb, w, 320, 210, 1, 1, [30, 90, 200]);
        let monitor = Bounds {
            left: 0,
            top: 0,
            width: w as i32,
            height: h as i32,
        };
        assert!(detect_rgb(&rgb, w, h, monitor).is_empty());
    }

    #[test]
    fn maps_negative_and_scaled_centers_with_clamping() {
        let monitor = Bounds {
            left: -1920,
            top: -340,
            width: 3840,
            height: 2160,
        };
        let centered = Candidate {
            min_x: 100,
            max_x: 147,
            min_y: 200,
            max_y: 219,
        };
        assert_eq!(
            map_anchor(monitor, 1440, 810, &centered),
            Some([-1590, 220])
        );
        let far = Candidate {
            min_x: 4000,
            max_x: 4000,
            min_y: 2000,
            max_y: 2000,
        };
        assert_eq!(map_anchor(monitor, 1440, 810, &far), Some([1919, 1819]));
        let empty = Bounds {
            left: 0,
            top: 0,
            width: 0,
            height: 1,
        };
        assert_eq!(map_anchor(empty, 80, 80, &centered), None);
    }

    #[test]
    fn decodes_synthetic_jpeg_and_maps_negative_origin() {
        let (w, h) = (80u32, 80u32);
        let mut rgb = filled(w, h, [30, 34, 40]);
        paint(&mut rgb, w, 20, 20, 40, 40, [240, 150, 40]);
        let jpeg = encode_jpeg(&rgb, w, h);
        let monitor = Bounds {
            left: -100,
            top: -50,
            width: 800,
            height: 800,
        };
        let found = detect(&jpeg, monitor);
        assert!(
            found
                .iter()
                .any(|p| (p[0] - 300).abs() <= 12 && (p[1] - 350).abs() <= 12),
            "{found:?}"
        );
    }

    #[test]
    fn caps_candidates_at_ninety_six() {
        let (w, h) = (192u32, 144u32);
        let mut rgb = filled(w, h, [25, 28, 32]);
        let mut made = 0;
        for row in 0..9u32 {
            for col in 0..12u32 {
                paint(
                    &mut rgb,
                    w,
                    4 + col * 16,
                    4 + row * 16,
                    10,
                    10,
                    [230, 120, 35],
                );
                made += 1;
            }
        }
        assert_eq!(made, 108);
        let monitor = Bounds {
            left: 0,
            top: 0,
            width: w as i32,
            height: h as i32,
        };
        let found = detect_rgb(&rgb, w, h, monitor);
        assert_eq!(found.len(), MAX_ANCHORS);
    }
}
