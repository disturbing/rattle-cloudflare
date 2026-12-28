//! Being a Workflow. After a restart the handler runs again from its start, and a step that was done gives its old result
//! without doing its work again. So whatever isn't the same each time (the time, random numbers, a request) goes in a step.

use crate::json::Json;
use crate::{Error, Fields, text, wire};

pub(crate) struct Class {
    pub name: String,
    pub handler: fn(&Steps, WorkflowEvent) -> Result<Json, Error>,
    pub rollback: Option<fn(Rollback) -> Result<(), Error>>,
}

/// A compensating action runs separately, after the original handler has returned.
pub struct Rollback {
    pub id: String,
    pub step: String,
    pub output: Option<String>,
    pub error: String,
}

pub struct WorkflowEvent {
    /// The instance's id.
    pub id: String,
    /// When it was made, in milliseconds since 1970.
    pub time: u64,
    pub parameters: Json,
}

/// How a step's work failed.
pub enum StepError {
    Retry(String),
    /// Fails the step at once, whatever its retries.
    Stop(String),
}

pub struct Retries {
    pub limit: u32,
    pub delay_ms: u64,
    /// Doubles the delay each time.
    pub exponential: bool,
}

pub struct Steps {
    can_rollback: bool,
    class: String,
}

impl Steps {
    /// Does a step's work, with Cloudflare's usual retries. The result is kept, at most 1 MiB of it.
    pub fn run<F: Fn() -> Result<String, StepError>>(&self, name: &str, work: F) -> Result<String, Error> {
        self.step(name, Json::Object(Vec::new()), false, work)
    }

    pub fn run_with<F: Fn() -> Result<String, StepError>>(&self, name: &str, retries: Retries, work: F) -> Result<String, Error> {
        let backoff = if retries.exponential { "exponential" } else { "constant" };
        let retries = Json::object(vec![
            ("limit", Json::int(retries.limit as i64)),
            ("delay", Json::int(retries.delay_ms as i64)),
            ("backoff", Json::text(backoff)),
        ]);
        self.step(name, Json::object(vec![("retries", retries)]), false, work)
    }

    /// Register compensation for this step only. Use Worker::workflow_with_rollback.
    pub fn run_with_rollback<F: Fn() -> Result<String, StepError>>(&self, name: &str, work: F) -> Result<String, Error> {
        if !self.can_rollback {
            return Err(Error(String::from("register a rollback handler for this Workflow")));
        }
        self.step(name, Json::Object(Vec::new()), true, work)
    }

    fn step<F: Fn() -> Result<String, StepError>>(&self, name: &str, config: Json, rollback: bool, work: F) -> Result<String, Error> {
        let mode = if rollback { "rollback" } else { "" };
        let mut reply = wire::call(43, &[name.as_bytes(), config.write().as_bytes(), mode.as_bytes()])?;
        loop {
            let mut fields = reply.unwrap_or(Vec::new()).into_iter();
            if text(fields.next()) == "done" {
                return Ok(text(fields.next()));
            }
            reply = match work() {
                Ok(value) => wire::call(44, &["ok".as_bytes(), value.as_bytes()])?,
                Err(StepError::Retry(why)) => wire::call(44, &["error".as_bytes(), why.as_bytes()])?,
                Err(StepError::Stop(why)) => wire::call(44, &["error".as_bytes(), why.as_bytes(), "stop".as_bytes()])?,
            };
        }
    }

    pub fn sleep(&self, name: &str, ms: u64) -> Result<(), Error> {
        wire::call(45, &["for".as_bytes(), name.as_bytes(), ms.to_string().as_bytes()])?;
        Ok(())
    }

    /// Until this time, in milliseconds since 1970.
    pub fn sleep_until(&self, name: &str, time: u64) -> Result<(), Error> {
        wire::call(45, &["until".as_bytes(), name.as_bytes(), time.to_string().as_bytes()])?;
        Ok(())
    }

    /// Waits for an event of this type, and gives its payload. After the timeout it is an error.
    pub fn wait_for_event(&self, name: &str, kind: &str, timeout_ms: u64) -> Result<Json, Error> {
        let timeout = timeout_ms.to_string();
        let reply = wire::call(45, &["event".as_bytes(), name.as_bytes(), kind.as_bytes(), timeout.as_bytes()])?;
        Json::parse(&text(reply.unwrap_or(Vec::new()).into_iter().next()))
    }

    /// The name of this Workflow's class.
    pub fn class(&self) -> &str {
        self.class.as_str()
    }
}

pub(crate) fn run(classes: &Vec<Class>, mut event: Fields) -> Result<(), Error> {
    let class = text(event.next());
    let id = text(event.next());
    let time = text(event.next()).parse::<u64>().unwrap_or(0);
    let parameters = Json::parse(&text(event.next()))?;
    for candidate in classes.iter() {
        if candidate.name == class {
            let output = (candidate.handler)(&Steps { class, can_rollback: candidate.rollback.is_some() }, WorkflowEvent { id, time, parameters })?;
            wire::call(46, &[output.write().as_bytes()])?;
            return Ok(());
        }
    }
    Err(Error(format!("this Worker has no Workflow {class}")))
}

pub(crate) fn rollback(classes: &Vec<Class>, mut event: Fields) -> Result<(), Error> {
    let class = text(event.next());
    let id = text(event.next());
    let step = text(event.next());
    let error = text(event.next());
    let output = event.next().map(|bytes| text(Some(bytes)));
    for candidate in classes.iter() {
        if candidate.name == class {
            if let Some(handler) = candidate.rollback {
                return handler(Rollback { id, step, output, error });
            }
        }
    }
    Err(Error(format!("no rollback handler for Workflow {class}")))
}
