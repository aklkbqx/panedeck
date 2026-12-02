mod bridges;
mod client;
pub mod decode;
mod doctor;
mod models;
mod probe;
mod profiles;
mod remote;

#[cfg(test)]
mod tests;

pub use bridges::{normalize_mode_id, normalize_usb_target};
pub use client::PaneDeckClient;
#[allow(unused_imports)]
pub use models::{
    AudioInfo, DdcState, DisplayInfo, DisplaySummary, DoctorReport, HostRuntimeStatus, KvmInfo,
    LogEntry, PeerDiscovery, PeerHealthInfo, RemoteSessionItem, StateSnapshot, TransportMode,
    UsbHubInfo, VcpReading, WakeRequest,
};
