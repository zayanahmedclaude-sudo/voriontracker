//! On-demand live view. A LiveKit room is joined and the screen is published
//! ONLY while the dashboard holds an active live-view request; nothing is
//! captured or sent otherwise. Replaces the hidden Electron BrowserWindow +
//! getUserMedia pipeline with the native LiveKit Rust SDK.

use anyhow::{anyhow, Context, Result};
use livekit::options::{TrackPublishOptions, VideoCodec, VideoEncoding};
use livekit::prelude::*;
use livekit::webrtc::native::yuv_helper;
use livekit::webrtc::prelude::{I420Buffer, RtcVideoSource, VideoFrame, VideoResolution, VideoRotation};
use livekit::webrtc::video_source::native::NativeVideoSource;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

// Same low-resource profile the Electron capture window used.
const WIDTH: u32 = 960;
const HEIGHT: u32 = 540;
const FPS: u64 = 15;
const MAX_BITRATE: u64 = 650_000;

struct Session {
    room: Room,
    stop: Arc<AtomicBool>,
    pump: tokio::task::JoinHandle<()>,
    events: tokio::task::JoinHandle<()>,
}

#[derive(Default)]
pub struct LiveView {
    session: Mutex<Option<Session>>,
    running: Arc<AtomicBool>,
}

impl LiveView {
    pub fn is_running(&self) -> bool { self.running.load(Ordering::Acquire) }

    pub async fn start(&self, http: reqwest::Client, server_url: String, auth_token: String, session_id: String) -> Result<()> {
        let mut guard = self.session.lock().await;
        if guard.is_some() && self.is_running() { return Ok(()); }
        if let Some(old) = guard.take() { shutdown(old).await; }

        let url = url::Url::parse(&server_url)?.join("/api/live/publisher-token")?;
        let res = http.post(url).bearer_auth(&auth_token).json(&json!({ "sessionId": session_id })).send().await?;
        let status = res.status();
        let body: Value = res.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            return Err(anyhow!(body.get("error").and_then(Value::as_str).map(str::to_string)
                .unwrap_or_else(|| format!("Failed to fetch publisher token ({status})"))));
        }
        let token = body.get("token").and_then(Value::as_str).context("publisher token missing")?;
        let livekit_url = body.get("livekitUrl").and_then(Value::as_str).context("livekitUrl missing")?;
        let room_name = body.get("roomName").and_then(Value::as_str).unwrap_or("").to_string();

        let mut options = RoomOptions::default();
        options.auto_subscribe = false;
        let (room, mut events) = tokio::time::timeout(Duration::from_secs(15), Room::connect(livekit_url, token, options))
            .await
            .map_err(|_| anyhow!("Timed out connecting to LiveKit"))??;
        tracing::info!("[LIVEKIT] connected to room {room_name}");

        let source = NativeVideoSource::new(VideoResolution { width: WIDTH, height: HEIGHT }, true);
        let track = LocalVideoTrack::create_video_track("screen", RtcVideoSource::Native(source.clone()));
        let publish = TrackPublishOptions {
            source: TrackSource::Screenshare,
            simulcast: false,
            video_codec: VideoCodec::VP8,
            video_encoding: Some(VideoEncoding { max_bitrate: MAX_BITRATE, max_framerate: FPS as f64 }),
            ..Default::default()
        };
        if let Err(e) = room.local_participant().publish_track(LocalTrack::Video(track), publish).await {
            let _ = room.close().await;
            return Err(anyhow!("LiveKit publisher failed to start: {e}"));
        }
        tracing::info!("[LIVEKIT] published screen {WIDTH}x{HEIGHT}@{FPS}fps, {MAX_BITRATE}bps");

        let stop = Arc::new(AtomicBool::new(false));
        self.running.store(true, Ordering::Release);

        // Frame pump on a dedicated blocking thread: GDI capture + BGRA→I420.
        let pump = {
            let stop = stop.clone();
            let running = self.running.clone();
            tokio::task::spawn_blocking(move || {
                let frame_interval = Duration::from_millis(1000 / FPS);
                let mut buffer = I420Buffer::new(WIDTH, HEIGHT);
                let started = Instant::now();
                while !stop.load(Ordering::Acquire) {
                    let tick = Instant::now();
                    if let Some(frame) = crate::platform::capture_primary(WIDTH, HEIGHT) {
                        let (sy, su, sv) = buffer.strides();
                        let (y, u, v) = buffer.data_mut();
                        // Windows BGRA in memory is libyuv "ARGB".
                        yuv_helper::argb_to_i420(&frame.bgra, WIDTH * 4, y, sy, u, su, v, sv, WIDTH as i32, HEIGHT as i32);
                        let mut vf = VideoFrame::new(VideoRotation::VideoRotation0, buffer);
                        vf.timestamp_us = started.elapsed().as_micros() as i64;
                        source.capture_frame(&vf);
                        buffer = vf.buffer;
                    }
                    let spent = tick.elapsed();
                    if spent < frame_interval { std::thread::sleep(frame_interval - spent); }
                }
                running.store(false, Ordering::Release);
            })
        };

        // Room events: a server-side disconnect ends the stream.
        let events = {
            let stop = stop.clone();
            let running = self.running.clone();
            tokio::spawn(async move {
                while let Some(event) = events.recv().await {
                    if let RoomEvent::Disconnected { reason } = event {
                        tracing::info!("[LIVEKIT] disconnected: {reason:?}");
                        stop.store(true, Ordering::Release);
                        running.store(false, Ordering::Release);
                        break;
                    }
                }
            })
        };

        *guard = Some(Session { room, stop, pump, events });
        Ok(())
    }

    pub async fn stop(&self) {
        let session = self.session.lock().await.take();
        if let Some(s) = session { shutdown(s).await; }
        self.running.store(false, Ordering::Release);
    }
}

async fn shutdown(s: Session) {
    s.stop.store(true, Ordering::Release);
    let _ = s.room.close().await;
    let _ = s.pump.await;
    s.events.abort();
}
