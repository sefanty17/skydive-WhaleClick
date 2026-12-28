pub struct Frame {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
}

pub enum FrameRead {
    Empty,
    Denied,
    Ready(Frame),
}

// Bound the size of GPU readbacks, and retain text detail in the returned image.
const MAX_SOURCE_EDGE: u32 = 8192;
const MAX_SOURCE_PIXELS: u64 = 32 * 1024 * 1024;
const OUTPUT_EDGE: u32 = 1440;
const MAX_FRAME_AGE_100NS: i128 = 12_000_000;

/// An expired compositor frame is a recoverable per-frame failure, not a
/// broken WGC session. The caller still has to revoke any previously cached
/// pixels and revalidate the next frame independently.
pub fn stale_frame_error(error: &str) -> bool {
    matches!(
        error,
        "WGC_FRAME_STALE_BEFORE_READBACK"
            | "WGC_FRAME_STALE_AFTER_GUARD"
            | "WGC_FRAME_STALE_AFTER_MAP"
            | "WGC_FRAME_STALE_AFTER_READBACK"
    )
}

// A WinRT TimeSpan is measured in 100 ns units. WGC's SystemRelativeTime is
// the compositor's QPC timestamp, rather than the time at which we poll.
fn timestamp_fresh(counter: i64, frequency: i64, timestamp_100ns: i64) -> bool {
    if counter < 0 || frequency <= 0 || timestamp_100ns <= 0 {
        return false;
    }
    let current_100ns = i128::from(counter) * 10_000_000 / i128::from(frequency);
    let age = current_100ns - i128::from(timestamp_100ns);
    // Tolerate sub-millisecond timestamp conversion rounding only.
    (-10_000..=MAX_FRAME_AGE_100NS).contains(&age)
}

fn validate_size(width: u32, height: u32) -> Result<(), String> {
    if width == 0
        || height == 0
        || width > MAX_SOURCE_EDGE
        || height > MAX_SOURCE_EDGE
        || u64::from(width) * u64::from(height) > MAX_SOURCE_PIXELS
    {
        return Err("WGC_SIZE_INVALID".into());
    }
    Ok(())
}

fn mapped_len(width: u32, height: u32, row_pitch: usize) -> Result<usize, String> {
    validate_size(width, height)?;
    let row_bytes = width as usize * 4;
    if row_pitch < row_bytes {
        return Err("WGC_ROW_PITCH_INVALID".into());
    }
    row_pitch
        .checked_mul(height as usize - 1)
        .and_then(|length| length.checked_add(row_bytes))
        .filter(|length| *length <= isize::MAX as usize)
        .ok_or_else(|| "WGC_MAPPED_LENGTH_INVALID".into())
}

fn process_bgra(bytes: &[u8], width: u32, height: u32, row_pitch: usize) -> Result<Frame, String> {
    if bytes.len() < mapped_len(width, height, row_pitch)? {
        return Err("WGC_MAPPED_FRAME_SHORT".into());
    }

    let long_edge = width.max(height);
    let out_width = if long_edge <= OUTPUT_EDGE {
        width
    } else {
        ((width * OUTPUT_EDGE + long_edge / 2) / long_edge).max(1)
    };
    let out_height = if long_edge <= OUTPUT_EDGE {
        height
    } else {
        ((height * OUTPUT_EDGE + long_edge / 2) / long_edge).max(1)
    };
    let out_row_bytes = out_width as usize * 4;
    let mut bgra = vec![0u8; out_row_bytes * out_height as usize];

    if long_edge <= OUTPUT_EDGE {
        let row_bytes = width as usize * 4;
        for (y, row) in bgra.chunks_exact_mut(row_bytes).enumerate() {
            let start = y * row_pitch;
            row.copy_from_slice(&bytes[start..start + row_bytes]);
            for pixel in row.chunks_exact_mut(4) {
                pixel[3] = 255;
            }
        }
    } else {
        // Reuse the same horizontal intervals for every row. The old loop
        // performed two divisions and extended a vector at every output pixel.
        // Keep precisely the original area average, including thin text strokes.
        let spans: Vec<(usize, usize, u32)> = (0..out_width)
            .map(|x| {
                let left = x * width / out_width;
                let right = (x + 1) * width / out_width;
                (left as usize * 4, right as usize * 4, right - left)
            })
            .collect();
        for (y, row) in bgra.chunks_exact_mut(out_row_bytes).enumerate() {
            let top = y as u32 * height / out_height;
            let bottom = (y as u32 + 1) * height / out_height;
            let top_offset = top as usize * row_pitch;
            let rows = bottom - top;
            for (pixel, &(left, right, columns)) in row.chunks_exact_mut(4).zip(&spans) {
                let count = rows * columns;
                if count == 1 {
                    // Most intervals are one pixel for common desktop sizes.
                    let start = top_offset + left;
                    pixel[..3].copy_from_slice(&bytes[start..start + 3]);
                } else {
                    let mut blue = 0u32;
                    let mut green = 0u32;
                    let mut red = 0u32;
                    for source_y in top..bottom {
                        let row_start = source_y as usize * row_pitch;
                        for source in bytes[row_start + left..row_start + right].chunks_exact(4) {
                            blue += u32::from(source[0]);
                            green += u32::from(source[1]);
                            red += u32::from(source[2]);
                        }
                    }
                    let round = count / 2;
                    pixel[0] = ((blue + round) / count) as u8;
                    pixel[1] = ((green + round) / count) as u8;
                    pixel[2] = ((red + round) / count) as u8;
                }
                pixel[3] = 255;
            }
        }
    }

    Ok(Frame {
        width: out_width,
        height: out_height,
        bgra,
    })
}

#[cfg(windows)]
mod windows_capture {
    use super::{mapped_len, process_bgra, timestamp_fresh, validate_size, FrameRead};
    use std::{
        marker::PhantomData,
        ptr::null_mut,
        rc::Rc,
        slice,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
    };
    use windows::{
        core::{factory, Error, Interface},
        Foundation::TypedEventHandler,
        Graphics::{
            Capture::{
                Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem,
                GraphicsCaptureSession,
            },
            DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
            SizeInt32,
        },
        Win32::{
            Foundation::HMODULE,
            Graphics::{
                Direct3D::D3D_DRIVER_TYPE_HARDWARE,
                Direct3D11::{
                    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Multithread,
                    ID3D11Texture2D, D3D11_BOX, D3D11_CPU_ACCESS_READ,
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ,
                    D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
                },
                Dxgi::{
                    Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC},
                    IDXGIDevice,
                },
                Gdi::HMONITOR,
            },
            System::WinRT::{
                Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
                Graphics::Capture::IGraphicsCaptureItemInterop,
                RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED,
            },
        },
    };
    use windows_sys::Win32::System::Performance::{
        QueryPerformanceCounter, QueryPerformanceFrequency,
    };

    const POOL_BUFFERS: i32 = 2;
    const MAX_PENDING_DRAIN: usize = 6;
    const PIXEL_FORMAT: DirectXPixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;

    // Fixed stage identifiers and HRESULTs only. Never include error messages
    // from interfaces that might refer to the captured display or its content.
    fn capture_error(stage: &'static str) -> impl FnOnce(Error) -> String {
        move |error| format!("{stage}:0x{:08X}", error.code().0 as u32)
    }

    // Keep the capture on the dedicated worker that initializes WinRT.
    struct WinRtApartment(PhantomData<Rc<()>>);

    impl WinRtApartment {
        fn initialize() -> Result<Self, String> {
            unsafe { RoInitialize(RO_INIT_MULTITHREADED) }
                .map_err(capture_error("WGC_INIT_MTA"))?;
            Ok(Self(PhantomData))
        }
    }

    impl Drop for WinRtApartment {
        fn drop(&mut self) {
            unsafe { RoUninitialize() };
        }
    }

    struct CapturedFrame(Direct3D11CaptureFrame);

    impl Drop for CapturedFrame {
        fn drop(&mut self) {
            let _ = self.0.Close();
        }
    }

    fn next_frame(pool: &Direct3D11CaptureFramePool) -> Result<Option<CapturedFrame>, String> {
        // The WinRT ABI can return success with a null frame when the pool is empty.
        // windows-rs' non-nullable projection would translate this into E_POINTER.
        let mut raw = null_mut();
        unsafe {
            (pool.vtable().TryGetNextFrame)(pool.as_raw(), &mut raw)
                .ok()
                .map_err(capture_error("WGC_NEXT_FRAME"))?;
            if raw.is_null() {
                Ok(None)
            } else {
                Ok(Some(CapturedFrame(Direct3D11CaptureFrame::from_raw(raw))))
            }
        }
    }

    fn frame_time_valid(timestamp: i64, stale_stage: &'static str) -> Result<(), String> {
        let mut counter = 0i64;
        let mut frequency = 0i64;
        if unsafe { QueryPerformanceCounter(&mut counter) } == 0 {
            return Err("WGC_QPC_COUNTER_FAILED".into());
        }
        if unsafe { QueryPerformanceFrequency(&mut frequency) } == 0 {
            return Err("WGC_QPC_FREQUENCY_FAILED".into());
        }
        if counter < 0 || frequency <= 0 || timestamp <= 0 {
            return Err("WGC_TIMESTAMP_INVALID".into());
        }
        if !timestamp_fresh(counter, frequency, timestamp) {
            let current_100ns = i128::from(counter) * 10_000_000 / i128::from(frequency);
            if i128::from(timestamp) > current_100ns + 10_000 {
                return Err("WGC_TIMESTAMP_AHEAD".into());
            }
            return Err(stale_stage.into());
        }
        Ok(())
    }

    pub struct WindowCapture {
        item: GraphicsCaptureItem,
        closed: Arc<AtomicBool>,
        closed_token: i64,
        session: GraphicsCaptureSession,
        pool: Direct3D11CaptureFramePool,
        size: SizeInt32,
        staging: Option<ID3D11Texture2D>,
        device: ID3D11Device,
        context: ID3D11DeviceContext,
        winrt_device: IDirect3DDevice,
        // This must drop last, after all WinRT objects have been released.
        _apartment: WinRtApartment,
    }

    impl WindowCapture {
        pub fn for_monitor(hmonitor: isize) -> Result<Self, String> {
            if hmonitor == 0 {
                return Err("WGC_MONITOR_INVALID".into());
            }
            let apartment = WinRtApartment::initialize()?;
            if !GraphicsCaptureSession::IsSupported().map_err(capture_error("WGC_SUPPORT_QUERY"))? {
                return Err("WGC_UNSUPPORTED".into());
            }
            let factory = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
                .map_err(capture_error("WGC_ITEM_FACTORY"))?;
            let item: GraphicsCaptureItem =
                unsafe { factory.CreateForMonitor(HMONITOR(hmonitor as _)) }
                    .map_err(capture_error("WGC_CREATE_FOR_MONITOR"))?;
            let size = item.Size().map_err(capture_error("WGC_ITEM_SIZE"))?;
            validate_size(size.Width as u32, size.Height as u32)?;

            let mut device = None;
            let mut context = None;
            unsafe {
                D3D11CreateDevice(
                    None,
                    D3D_DRIVER_TYPE_HARDWARE,
                    HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    None,
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )
                .map_err(capture_error("WGC_D3D11_CREATE_DEVICE"))?;
            }
            let device = device.ok_or("WGC_DEVICE_MISSING")?;
            let context = context.ok_or("WGC_CONTEXT_MISSING")?;

            // The free-threaded frame pool also has access to this device.
            let multithread: ID3D11Multithread = context
                .cast()
                .map_err(capture_error("WGC_MULTITHREAD_INTERFACE"))?;
            let _ = unsafe { multithread.SetMultithreadProtected(true) };

            let dxgi: IDXGIDevice = device.cast().map_err(capture_error("WGC_DXGI_DEVICE"))?;
            let inspectable = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
                .map_err(capture_error("WGC_WINRT_DEVICE_CREATE"))?;
            let winrt_device: IDirect3DDevice = inspectable
                .cast()
                .map_err(capture_error("WGC_WINRT_DEVICE_CAST"))?;

            let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
                &winrt_device,
                PIXEL_FORMAT,
                POOL_BUFFERS,
                size,
            )
            .map_err(capture_error("WGC_POOL_CREATE"))?;
            let session = pool
                .CreateCaptureSession(&item)
                .map_err(capture_error("WGC_SESSION_CREATE"))?;
            let closed = Arc::new(AtomicBool::new(false));
            let closed_flag = Arc::clone(&closed);
            let closed_token = item
                .Closed(&TypedEventHandler::new(move |_, _| {
                    closed_flag.store(true, Ordering::Release);
                    Ok(())
                }))
                .map_err(capture_error("WGC_REGISTER_CLOSED"))?;

            // Retain the default system capture border and use only the supplied target.
            let capture = Self {
                item,
                closed,
                closed_token,
                session,
                pool,
                size,
                staging: None,
                device,
                context,
                winrt_device,
                _apartment: apartment,
            };
            // Cursor motion is not a change to the target UI. Including the
            // pointer would invalidate the local click/drag verification just
            // as the character arrives at its target.
            capture
                .session
                .SetIsCursorCaptureEnabled(false)
                .map_err(capture_error("WGC_DISABLE_CURSOR"))?;
            capture
                .session
                .StartCapture()
                .map_err(capture_error("WGC_START"))?;
            Ok(capture)
        }

        pub fn frame_guarded(&mut self, guard: impl FnOnce() -> bool) -> Result<FrameRead, String> {
            if self.closed.load(Ordering::Acquire) {
                return Err("WGC_TARGET_CLOSED".into());
            }
            let Some(mut frame) = next_frame(&self.pool)? else {
                return Ok(FrameRead::Empty);
            };
            // A free-threaded producer can refill a released slot during the
            // drain. Bound the drain while preferring the newest available frame.
            for _ in 1..MAX_PENDING_DRAIN {
                let Some(newer) = next_frame(&self.pool)? else {
                    break;
                };
                frame = newer;
            }
            let timestamp = frame
                .0
                .SystemRelativeTime()
                .map_err(capture_error("WGC_FRAME_TIMESTAMP"))?
                .Duration;
            frame_time_valid(timestamp, "WGC_FRAME_STALE_BEFORE_READBACK")?;
            let size = frame
                .0
                .ContentSize()
                .map_err(capture_error("WGC_FRAME_SIZE"))?;
            validate_size(size.Width as u32, size.Height as u32)?;

            if size != self.size {
                // The previous pool dimensions may clip this frame. Rebuild
                // after releasing it and wait for a complete frame.
                drop(frame);
                self.pool
                    .Recreate(&self.winrt_device, PIXEL_FORMAT, POOL_BUFFERS, size)
                    .map_err(capture_error("WGC_POOL_RECREATE"))?;
                self.size = size;
                self.staging = None;
                return Ok(FrameRead::Empty);
            }

            // Only check a frame that could actually be read back. The caller
            // can reject it without destroying the capture session or mapping
            // any of the frame's pixels into CPU memory.
            if !guard() {
                return Ok(FrameRead::Denied);
            }
            frame_time_valid(timestamp, "WGC_FRAME_STALE_AFTER_GUARD")?;

            let surface = frame
                .0
                .Surface()
                .map_err(capture_error("WGC_FRAME_SURFACE"))?;
            let access: IDirect3DDxgiInterfaceAccess = surface
                .cast()
                .map_err(capture_error("WGC_SURFACE_DXGI_ACCESS"))?;
            let texture: ID3D11Texture2D =
                unsafe { access.GetInterface() }.map_err(capture_error("WGC_SURFACE_TEXTURE"))?;
            let width = size.Width as u32;
            let height = size.Height as u32;
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            unsafe { texture.GetDesc(&mut desc) };
            if desc.Width < width
                || desc.Height < height
                || desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM
                || desc.SampleDesc.Count != 1
            {
                return Err("WGC_TEXTURE_DESC_INVALID".into());
            }

            if self.staging.is_none() {
                let desc = D3D11_TEXTURE2D_DESC {
                    Width: width,
                    Height: height,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_STAGING,
                    CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                    ..Default::default()
                };
                unsafe {
                    self.device
                        .CreateTexture2D(&desc, None, Some(&mut self.staging))
                }
                .map_err(capture_error("WGC_STAGING_CREATE"))?;
            }
            let staging = self.staging.as_ref().ok_or("WGC_STAGING_MISSING")?;
            let area = D3D11_BOX {
                left: 0,
                top: 0,
                front: 0,
                right: width,
                bottom: height,
                back: 1,
            };
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            unsafe {
                self.context
                    .CopySubresourceRegion(staging, 0, 0, 0, 0, &texture, 0, Some(&area));
                self.context
                    .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                    .map_err(capture_error("WGC_MAP_READBACK"))?;
            }

            // Map has synchronized the copy into our staging texture. The
            // captured surface and pool buffer are no longer needed. Release
            // them before CPU resampling so the compositor can deliver fresh
            // frames rather than retaining an old two-frame backlog.
            drop(texture);
            drop(access);
            drop(surface);
            drop(frame);

            let result = (|| {
                frame_time_valid(timestamp, "WGC_FRAME_STALE_AFTER_MAP")?;
                if mapped.pData.is_null() {
                    return Err("WGC_MAPPED_POINTER_NULL".into());
                }
                let pitch = mapped.RowPitch as usize;
                let len = mapped_len(width, height, pitch)?;
                let bytes = unsafe { slice::from_raw_parts(mapped.pData.cast::<u8>(), len) };
                process_bgra(bytes, width, height, pitch)
            })();
            unsafe { self.context.Unmap(staging, 0) };
            let frame = result?;
            frame_time_valid(timestamp, "WGC_FRAME_STALE_AFTER_READBACK")?;
            Ok(FrameRead::Ready(frame))
        }
    }

    impl Drop for WindowCapture {
        fn drop(&mut self) {
            let _ = self.item.RemoveClosed(self.closed_token);
            let _ = self.session.Close();
            let _ = self.pool.Close();
        }
    }
}

#[cfg(windows)]
pub use windows_capture::WindowCapture;

#[cfg(not(windows))]
pub struct WindowCapture;

#[cfg(not(windows))]
impl WindowCapture {
    pub fn for_monitor(_hmonitor: isize) -> Result<Self, String> {
        Err("WGC_UNSUPPORTED".into())
    }

    pub fn frame_guarded(&mut self, _guard: impl FnOnce() -> bool) -> Result<FrameRead, String> {
        Err("WGC_UNSUPPORTED".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_padded_rows_and_sets_opaque_alpha() {
        let bytes = [
            10, 20, 30, 0, 40, 50, 60, 80, 0, 0, 0, 0, 90, 100, 110, 0, 120, 130, 140, 255,
        ];
        let frame = process_bgra(&bytes, 2, 2, 12).unwrap();
        assert_eq!((frame.width, frame.height), (2, 2));
        assert_eq!(
            frame.bgra,
            [10, 20, 30, 255, 40, 50, 60, 255, 90, 100, 110, 255, 120, 130, 140, 255,]
        );
    }

    #[test]
    fn scales_the_full_frame_proportionally() {
        let width = OUTPUT_EDGE * 2;
        let mut bytes = vec![0_u8; width as usize * 2 * 4];
        for y in 0..2 {
            for x in 0..width as usize {
                let offset = (y * width as usize + x) * 4;
                bytes[offset..offset + 4].copy_from_slice(if x % 2 == 0 {
                    &[20, 40, 60, 0]
                } else {
                    &[40, 60, 80, 0]
                });
            }
        }
        // Color the final source pixel, checking that the edge stays visible.
        let len = bytes.len();
        bytes[len - 4..].copy_from_slice(&[80, 100, 120, 0]);
        let frame = process_bgra(&bytes, width, 2, width as usize * 4).unwrap();
        assert_eq!((frame.width, frame.height), (OUTPUT_EDGE, 1));
        assert_eq!(frame.bgra.len(), OUTPUT_EDGE as usize * 4);
        assert_eq!(&frame.bgra[..4], &[30, 50, 70, 255]);
        assert_eq!(&frame.bgra[frame.bgra.len() - 4..], &[40, 60, 80, 255]);
    }

    #[test]
    fn odd_padded_desktop_keeps_exact_rounded_area_average() {
        let (width, height) = (OUTPUT_EDGE + 17, 73u32);
        let pitch = width as usize * 4 + 12;
        let mut bytes = vec![229u8; pitch * height as usize];
        for y in 0..height as usize {
            for x in 0..width as usize {
                let start = y * pitch + x * 4;
                bytes[start..start + 4].copy_from_slice(&[
                    ((x * 31 + y * 7) % 256) as u8,
                    ((x * 13 + y * 23) % 256) as u8,
                    ((x * 5 + y * 41) % 256) as u8,
                    37,
                ]);
            }
        }
        let frame = process_bgra(&bytes, width, height, pitch).unwrap();
        assert_eq!(frame.width, OUTPUT_EDGE);
        assert_eq!(frame.height, (height * OUTPUT_EDGE + width / 2) / width);
        for y in 0..frame.height {
            let top = y * height / frame.height;
            let bottom = (y + 1) * height / frame.height;
            for x in 0..frame.width {
                let left = x * width / frame.width;
                let right = (x + 1) * width / frame.width;
                let mut sum = [0u32; 3];
                for source_y in top..bottom {
                    for source_x in left..right {
                        let start = source_y as usize * pitch + source_x as usize * 4;
                        for channel in 0..3 {
                            sum[channel] += u32::from(bytes[start + channel]);
                        }
                    }
                }
                let count = (right - left) * (bottom - top);
                let expected = sum.map(|channel| ((channel + count / 2) / count) as u8);
                let i = ((y * frame.width + x) * 4) as usize;
                assert_eq!(
                    &frame.bgra[i..i + 4],
                    &[expected[0], expected[1], expected[2], 255]
                );
            }
        }
    }

    #[test]
    fn rejects_invalid_dimensions_and_short_rows() {
        assert!(process_bgra(&[], 0, 1, 4).is_err());
        assert!(process_bgra(&[], 8193, 1, 32772).is_err());
        assert!(process_bgra(&[0; 8], 2, 2, 4).is_err());
        assert!(process_bgra(&[0; 19], 2, 2, 12).is_err());
        assert!(mapped_len(2, 3, usize::MAX).is_err());
    }

    #[test]
    fn rejects_old_and_invalid_compositor_timestamps() {
        let frequency = 10_000_000;
        let now = 100_000_000;
        assert!(timestamp_fresh(now, frequency, now - 2_000_000));
        assert!(!timestamp_fresh(now, frequency, now - 20_000_000));
        assert!(!timestamp_fresh(now, frequency, now + 1_000_000));
        assert!(!timestamp_fresh(now, 0, now));
        assert!(!timestamp_fresh(now, frequency, 0));
        assert!(timestamp_fresh(25_000_000, 2_500_000, now));
    }

    #[test]
    fn only_compositor_age_failures_are_retryable_without_session_reset() {
        for error in [
            "WGC_FRAME_STALE_BEFORE_READBACK",
            "WGC_FRAME_STALE_AFTER_GUARD",
            "WGC_FRAME_STALE_AFTER_MAP",
            "WGC_FRAME_STALE_AFTER_READBACK",
        ] {
            assert!(stale_frame_error(error));
        }
        for error in [
            "WGC_TIMESTAMP_AHEAD",
            "WGC_TIMESTAMP_INVALID",
            "WGC_TARGET_CLOSED",
            "WGC_MAP_READBACK:0x80004005",
        ] {
            assert!(!stale_frame_error(error));
        }
    }
}
