//! What the shared Endpoint and Router can fail at.
//!
//! `network` is a leaf: it names no protocol and no domain error. Each caller
//! maps these at its own boundary — onboarding to `OnboardingError`,
//! synchronization to a session error.

/// A failure of the shared Endpoint or Router itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NetworkError {
    /// The endpoint could not be bound.
    Readiness,
    /// The router did not shut down cleanly.
    Shutdown,
}

/// A TLS no_application_protocol alert; timeouts and other handshake failures
/// are not evidence that the peer needs an upgrade.
pub(crate) fn no_common_protocol(error: &iroh::endpoint::ConnectError) -> bool {
    use iroh::endpoint::{ConnectError, ConnectingError, ConnectionError, TransportErrorCode};
    let alert = TransportErrorCode::crypto(120);
    let connection_error = match error {
        ConnectError::Connection { source, .. }
        | ConnectError::Connecting {
            source: ConnectingError::ConnectionError { source, .. },
            ..
        } => source,
        _ => return false,
    };
    match connection_error {
        ConnectionError::TransportError(error) => error.code == alert,
        ConnectionError::ConnectionClosed(close) => close.error_code == alert,
        _ => false,
    }
}
