//! One byte-bounded transcript writer per driver. A flush barrier commits all
//! earlier output before that worker emits Finished/Failed. Never block a queue
//! producer with the Runtime locked.
use super::{wake_driver, EventKind, Service};
use crate::{
    byte_channel::{self, Receiver, Sender},
    model::{ExecutionFailure, FailureKind},
};
use std::{
    sync::{mpsc, Arc, OnceLock},
    thread,
};

pub(in crate::server) enum OutputMessage {
    Text { execution_id: String, text: String },
    Flush(mpsc::Sender<Result<(), ExecutionFailure>>),
}

impl byte_channel::Size for OutputMessage {
    fn bytes(&self) -> usize {
        match self {
            Self::Text { text, .. } => text.capacity(),
            Self::Flush(_) => 0,
        }
    }
}

pub(super) type WriterFailure = Arc<OnceLock<ExecutionFailure>>;

fn persistence(message: impl Into<String>) -> ExecutionFailure {
    ExecutionFailure::new(FailureKind::Persistence, message)
}

pub(in crate::server) fn output_channel() -> (Sender<OutputMessage>, Receiver<OutputMessage>) {
    byte_channel::channel(256, 8 * 1024 * 1024)
}

pub(super) fn start(
    service: Arc<Service>,
    failure: WriterFailure,
) -> std::io::Result<(Sender<OutputMessage>, thread::JoinHandle<()>)> {
    let (tx, rx) = output_channel();
    let writer = thread::Builder::new()
        .name("pi-n-output".into())
        .spawn(move || {
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                persist_outputs(service.clone(), rx, failure.clone())
            }))
            .is_err()
            {
                let _ = failure.set(persistence("Output writer panicked"));
                wake_driver(&service);
            }
        })?;
    Ok((tx, writer))
}

pub(super) fn flush(tx: &Sender<OutputMessage>) -> Result<(), ExecutionFailure> {
    let (reply, ack) = mpsc::channel();
    tx.send(OutputMessage::Flush(reply))
        .map_err(|_| persistence("Output writer stopped before execution finished"))?;
    ack.recv()
        .map_err(|_| persistence("Output writer stopped before flushing"))?
}

pub(in crate::server) fn persist_outputs(
    service: Arc<Service>,
    rx: Receiver<OutputMessage>,
    failure: WriterFailure,
) {
    while let Ok(first) = rx.recv() {
        let mut events = Vec::with_capacity(64);
        let mut barrier = None;
        let mut bytes = 0;
        let mut next = Some(first);
        while let Some(message) = next {
            match message {
                OutputMessage::Text { execution_id, text } => {
                    bytes += text.len();
                    events.push(EventKind::Output { execution_id, text });
                }
                OutputMessage::Flush(reply) => {
                    barrier = Some(reply);
                    break;
                }
            }
            if events.len() == 64 || bytes >= 1024 * 1024 {
                break;
            }
            next = rx.try_recv().ok();
        }
        if failure.get().is_none() && !events.is_empty() {
            // Publish the fault before releasing the same lock used for admission.
            match service.runtime.lock() {
                Ok(mut runtime) => {
                    if let Err(error) = runtime.emit_outputs(events) {
                        let _ =
                            failure.set(persistence(format!("Cannot persist Pi output: {error}")));
                    }
                }
                Err(error) => {
                    let _ = failure.set(persistence(format!("Output writer unavailable: {error}")));
                }
            }
            if failure.get().is_some() {
                wake_driver(&service);
            }
        }
        if let Some(reply) = barrier {
            let _ = reply.send(failure.get().cloned().map_or(Ok(()), Err));
        }
    }
    if crate::trace_enabled() {
        eprintln!(
            "[Pi^n] [Writer] output_queue_peak_bytes={}",
            rx.peak_bytes()
        );
    }
}
