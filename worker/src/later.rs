//! Work for after the answer, so that nobody waits for it.

use std::sync::Mutex;

use crate::{Error, wire};

pub(crate) struct Job {
    pub work: fn(Vec<u8>) -> Result<(), Error>,
    pub argument: Vec<u8>,
}

static JOBS: Mutex<Vec<Job>> = Mutex::new(Vec::new());

/// Runs this work after the response or a method's result is sent, in any handler and as often as wanted. From this call on, the
/// program goes on even if the client leaves. The jobs run one after another. An error in one is logged, and changes nothing else.
///
/// Cloudflare stops them 30 seconds after the response. Send longer work, or work that must not be lost, to a `Queue`.
pub fn wait_until(work: fn(Vec<u8>) -> Result<(), Error>, argument: Vec<u8>) {
    if let Err(error) = wire::call(49, &[]) {
        eprintln!("wait_until: {}", error.0);
    }
    add(Job { work, argument });
}

pub(crate) fn add(job: Job) {
    JOBS.lock().expect("no other thread").push(job);
}

/// Runs the jobs, and those that they add.
pub(crate) fn run() {
    loop {
        let jobs = std::mem::take(&mut *JOBS.lock().expect("no other thread"));
        if jobs.is_empty() {
            return;
        }
        for job in jobs.into_iter() {
            if let Err(error) = (job.work)(job.argument) {
                eprintln!("work after the answer failed: {}", error.0);
            }
        }
    }
}
