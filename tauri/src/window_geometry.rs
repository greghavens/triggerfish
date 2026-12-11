use std::{cell::Cell, rc::Rc, time::Duration};

use gtk::{gdk, glib, prelude::WidgetExt};
use serde::Deserialize;
use tauri::{utils::config::WindowConfig, AppHandle, Manager, WebviewWindow};
use tauri_plugin_window_state::{AppHandleExt, StateFlags, WindowExt};

#[derive(Deserialize)]
struct WindowState {
    width: i32,
    height: i32,
    maximized: bool,
    fullscreen: bool,
}

pub struct SavedGeometry(Option<WindowState>);

fn logical_dimension(physical: i32, scale: i32, min: Option<f64>, max: Option<f64>) -> i32 {
    let logical = (f64::from(physical) / f64::from(scale)).round();
    let min = min.unwrap_or(1.0).ceil().max(1.0);
    logical.clamp(min, max.unwrap_or(f64::from(i32::MAX)).floor().max(min)) as i32
}

impl SavedGeometry {
    pub fn initial_size(&self) -> Option<(f64, f64)> {
        let saved = self.0.as_ref()?;
        if saved.maximized || saved.fullscreen {
            return None;
        }
        Some((f64::from(saved.width), f64::from(saved.height)))
    }

    pub fn load(app: &AppHandle, label: &str) -> Self {
        let state = (|| {
            let path = app.path().app_config_dir().ok()?.join(app.filename());
            let file = std::fs::File::open(path).ok()?;
            let mut windows: std::collections::HashMap<String, WindowState> =
                serde_json::from_reader(std::io::BufReader::new(file)).ok()?;
            windows
                .remove(label)
                .filter(|size| size.width > 0 && size.height > 0)
        })();
        Self(state)
    }

    pub fn restore(&self, window: &WebviewWindow, config: &WindowConfig) -> tauri::Result<()> {
        let mut flags = StateFlags::all() - StateFlags::SIZE - StateFlags::VISIBLE;
        if let Some(saved) = &self.0 {
            if saved.maximized || saved.fullscreen {
                flags |= StateFlags::SIZE;
            } else if config.visible {
                let native = window.gtk_window()?;
                let pending = Rc::new(Cell::new(Some((saved.width, saved.height))));
                let (min_width, min_height) = (config.min_width, config.min_height);
                let (max_width, max_height) = (config.max_width, config.max_height);
                native.connect_map(move |window| {
                    let Some((width, height)) = pending.take() else {
                        return;
                    };
                    let window = window.clone();
                    let pending = Rc::clone(&pending);
                    // Wayland reports the output after mapping. A main-loop
                    // source gets the settled scale even without further frames.
                    glib::timeout_add_local_once(Duration::from_millis(100), move || {
                        if !window.is_mapped() {
                            pending.set(Some((width, height)));
                            return;
                        }
                        if let Some(surface) = window.window() {
                            if !surface.state().intersects(
                                gdk::WindowState::MAXIMIZED | gdk::WindowState::FULLSCREEN,
                            ) {
                                let scale = surface.scale_factor().max(1);
                                let width = logical_dimension(width, scale, min_width, max_width);
                                let height =
                                    logical_dimension(height, scale, min_height, max_height);
                                if surface.width() != width || surface.height() != height {
                                    // Resize the mapped GDK toplevel directly.
                                    // GTK's queued resize can leave it unchanged on Wayland.
                                    surface.resize(width, height);
                                }
                            }
                        } else {
                            pending.set(Some((width, height)));
                        }
                    });
                });
            }
        }
        if let Err(error) = window.restore_state(flags) {
            eprintln!("Could not restore Tidepool window state: {error}");
        }
        if config.visible {
            window.show()?;
        }
        Ok(())
    }
}
