#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audiobookshelf;
mod catalog;
mod engine;
mod library;
mod metadata;
mod webart;

#[tauri::command]
async fn book_extras(
    files: Vec<String>,
    folder: Option<String>,
) -> Result<library::Extras, String> {
    tauri::async_runtime::spawn_blocking(move || match folder {
        Some(folder) => library::folder_book_extras(&files, std::path::Path::new(&folder)),
        None => library::book_extras(&files),
    })
    .await
    .map_err(|error| error.to_string())
}

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{AppHandle, Emitter, Manager};

#[tauri::command]
async fn list_documents(root: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || library::list_documents(root))
        .await
        .map_err(|error| error.to_string())?
}

#[derive(Default)]
struct ActiveJob(Mutex<Option<Arc<AtomicBool>>>);

#[tauri::command]
async fn scan_book(root: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || library::collect_book_files(root))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Default, serde::Serialize)]
struct OutputCheck {
    files: Vec<String>,
    occupied: Vec<String>,
    unavailable: Vec<String>,
}

#[tauri::command]
async fn existing_outputs(paths: Vec<String>, strict: bool) -> Result<OutputCheck, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut found = OutputCheck::default();
        let mut reachable_roots = std::collections::HashMap::new();
        for path in paths {
            match std::fs::metadata(&path) {
                Ok(metadata) => {
                    if metadata.is_file() {
                        found.files.push(path.clone());
                    }
                    found.occupied.push(path);
                }
                Err(error) => {
                    // A missing file on an accessible volume is different from a
                    // disconnected drive or share, which can also return NotFound.
                    let missing = error.kind() == std::io::ErrorKind::NotFound;
                    let root_available = if missing {
                        let root = std::path::Path::new(&path)
                            .ancestors()
                            .filter(|ancestor| !ancestor.as_os_str().is_empty())
                            .last()
                            .filter(|ancestor| ancestor.has_root());
                        root.map(|root| {
                            *reachable_roots.entry(root.to_path_buf()).or_insert_with(|| {
                                std::fs::metadata(root).is_ok_and(|metadata| metadata.is_dir())
                            })
                        }).unwrap_or(true)
                    } else {
                        false
                    };
                    if !missing || !root_available {
                        if strict {
                            return Err(format!("Cannot check {path}: {error} (destination may be unavailable)"));
                        }
                        found.unavailable.push(path);
                    }
                }
            }
        }
        Ok(found)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn open_folder(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        open_in_explorer(&engine::absolute_path(&path)?)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn open_output_folder(output: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let output = engine::absolute_path(&output)?;
        let folder = output.parent().ok_or("Could not find the output folder.")?;
        open_in_explorer(folder)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn open_in_explorer(folder: &std::path::Path) -> Result<(), String> {
    if !folder.is_dir() {
        return Err(format!("Folder is unavailable: {}", folder.display()));
    }
    std::process::Command::new("explorer.exe")
        .arg(folder)
        .spawn()
        .map_err(|error| format!("Could not open '{}': {error}", folder.display()))?;
    Ok(())
}

#[tauri::command]
async fn search_google(query: String) -> Result<(), String> {
    if query.trim().is_empty() {
        return Err("Enter a title or author to search.".into());
    }
    let url = reqwest::Url::parse_with_params("https://www.google.com/search", &[("q", query)])
        .map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || open_browser(url.as_str()))
        .await
        .map_err(|error| error.to_string())?
}

#[cfg(windows)]
fn open_browser(url: &str) -> Result<(), String> {
    use std::ptr::null;
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

    let url: Vec<u16> = url.encode_utf16().chain([0]).collect();
    // The URL is a null-terminated buffer that stays live for the call.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            null(),
            url.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize <= 32 {
        return Err(format!(
            "Could not open the default browser (code {}).",
            result as isize
        ));
    }
    Ok(())
}

#[cfg(not(windows))]
fn open_browser(_: &str) -> Result<(), String> {
    Err("Opening a browser is supported on Windows.".into())
}

#[tauri::command]
async fn convert(app: AppHandle, request: engine::Conversion) -> Result<String, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    let job = app.state::<ActiveJob>();
    {
        let mut active = job.0.lock().map_err(|e| e.to_string())?;
        if active.is_some() {
            return Err("A book is already converting.".into());
        }
        *active = Some(cancel.clone());
    }
    let events = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        engine::convert(request, &cancel, |percent| {
            let _ = events.emit("conversion-progress", percent);
        })
    })
    .await;
    job.0.lock().map_err(|e| e.to_string())?.take();
    result.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn clear_conversion_marker(
    files: Vec<String>,
    folder: Option<String>,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        engine::markers::clear_conversion_marker(&files, folder.as_deref().map(std::path::Path::new))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn enqueue_jobs(
    app: AppHandle,
    scheduler: tauri::State<'_, engine::scheduler::Scheduler>,
    jobs: Vec<engine::scheduler::QueuedJob>,
) -> Result<(), String> {
    scheduler.enqueue(app, jobs)
}

#[tauri::command]
fn cancel_job(
    app: AppHandle,
    scheduler: tauri::State<'_, engine::scheduler::Scheduler>,
    job_id: String,
) -> Result<bool, String> {
    scheduler.cancel(app, &job_id)
}

#[tauri::command]
fn configure_engine(
    scheduler: tauri::State<'_, engine::scheduler::Scheduler>,
    max_concurrent_convert: Option<usize>,
    worker_limit: Option<engine::turbo::WorkerLimit>,
    ffmpeg_dir: Option<String>,
) -> Result<(), String> {
    if let Some(dir) = ffmpeg_dir {
        engine::process::set_custom_bin_dir(Some(dir));
    }
    scheduler.configure(max_concurrent_convert, worker_limit)
}

#[tauri::command]
async fn check_media_tools() -> Result<engine::process::MediaToolsStatus, String> {
    tauri::async_runtime::spawn_blocking(engine::process::check_media_tools)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn cancel_conversion(job: tauri::State<'_, ActiveJob>) -> Result<(), String> {
    if let Some(cancel) = job.0.lock().map_err(|e| e.to_string())?.as_ref() {
        cancel.store(true, Ordering::SeqCst);
    }
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .manage(ActiveJob::default())
        .manage(engine::scheduler::Scheduler::default())
        .plugin(tauri_plugin_dialog::init())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let single_active = window
                    .state::<ActiveJob>()
                    .0
                    .lock()
                    .is_ok_and(|active| active.is_some());
                let scheduler_active = window
                    .state::<engine::scheduler::Scheduler>()
                    .has_active_jobs();
                if single_active || scheduler_active {
                    api.prevent_close();
                    let _ = window.emit("conversion-active", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            scan_book,
            book_extras,
            list_documents,
            metadata::inspect_book,
            metadata::read_book_cover,
            metadata::preview_cover,
            webart::search_covers,
            webart::import_cover,
            catalog::search_online_metadata,
            catalog::fetch_better_covers,
            existing_outputs,
            audiobookshelf::match_audiobookshelf_folders,
            audiobookshelf::match_audiobookshelf_subfolders,
            audiobookshelf::list_audiobookshelf_libraries,
            audiobookshelf::scan_audiobookshelf_library,
            open_folder,
            open_output_folder,
            search_google,
            convert,
            cancel_conversion,
            enqueue_jobs,
            cancel_job,
            configure_engine,
            check_media_tools,
            clear_conversion_marker,
            library::scan_library,
            library::regroup_folder,
            library::folder_modified_dates,
            library::save_project,
            library::list_projects,
            library::load_project,
            library::delete_project,
            library::load_preferences,
            library::save_preferences,
            library::load_audiobookshelf_index,
            library::save_audiobookshelf_index
        ])
        .run(tauri::generate_context!())
        .expect("Audioforge could not start");
}
#[cfg(test)]
mod sample_test;
