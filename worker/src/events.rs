//! What starts a program, and the handlers for it.

use crate::objects::{self, Class, ObjectContext};
use crate::queues::{self, Batch};
use crate::sockets::{Handlers, Socket, SocketMessage};
use crate::{Error, Request, Response, push_headers, request, text, wire};

/// A Worker's handlers. `run` calls the one for the event that this program was started for.
pub struct Worker {
    fetch: Option<fn(Request) -> Response>,
    scheduled: Option<fn(Scheduled) -> Result<(), Error>>,
    queue: Option<fn(Batch) -> Result<(), Error>>,
    objects: Vec<Class>,
}

/// A cron event.
pub struct Scheduled {
    pub cron: String,
    /// When it was due, in milliseconds since 1970.
    pub time: u64,
}

/// A Worker that only answers requests.
pub fn serve(handler: fn(Request) -> Response) {
    Worker::new().fetch(handler).run();
}

impl Worker {
    pub fn new() -> Worker {
        Worker { fetch: None, scheduled: None, queue: None, objects: Vec::new() }
    }

    pub fn fetch(mut self, handler: fn(Request) -> Response) -> Worker {
        self.fetch = Some(handler);
        self
    }

    /// After an error, Cloudflare records the event as failed.
    pub fn scheduled(mut self, handler: fn(Scheduled) -> Result<(), Error>) -> Worker {
        self.scheduled = Some(handler);
        self
    }

    /// The messages that aren't retried are done when the handler returns. After an error, all are sent again.
    pub fn queue(mut self, handler: fn(Batch) -> Result<(), Error>) -> Worker {
        self.queue = Some(handler);
        self
    }

    /// A Durable Object's handlers. Name its class to the build too, with `--object`.
    pub fn object(
        mut self,
        class: &str,
        fetch: fn(&ObjectContext, Request) -> Response,
        alarm: fn(&ObjectContext) -> Result<(), Error>,
    ) -> Worker {
        self.objects.push(Class { name: String::from(class), fetch, alarm, sockets: None });
        self
    }

    /// What a Durable Object does with its WebSockets' messages, and when one closes. Name the class with `object` first.
    pub fn websocket(
        mut self,
        class: &str,
        message: fn(&ObjectContext, &Socket, SocketMessage) -> Result<(), Error>,
        close: fn(&ObjectContext, &Socket, u16, &str) -> Result<(), Error>,
    ) -> Worker {
        for candidate in self.objects.iter_mut() {
            if candidate.name == class {
                candidate.sockets = Some(Handlers { message, close });
            }
        }
        self
    }

    pub fn run(self) {
        let event = wire::call(0, &[]).expect("the host gives the event");
        let mut event = event.unwrap_or(Vec::new()).into_iter();
        let kind = text(event.next());
        let result = match (kind.as_str(), self.fetch, self.scheduled, self.queue) {
            ("fetch", Some(handler), _, _) => {
                respond(handler(request(event)))
            }
            ("scheduled", _, Some(handler), _) => {
                let cron = text(event.next());
                let time = text(event.next()).parse::<u64>().unwrap_or(0);
                handler(Scheduled { cron, time })
            }
            ("queue", _, _, Some(handler)) => handler(queues::batch(event)),
            ("object", _, _, _) => objects::run(&self.objects, event),
            _ => Err(Error(format!("this Worker has no handler for the event {kind}"))),
        };
        if let Err(error) = result {
            wire::call(22, &[error.0.as_bytes()]).expect("the host takes the error");
        }
    }
}

pub(crate) fn respond(response: Response) -> Result<(), Error> {
    let status = response.status.to_string();
    let mut fields: Vec<&[u8]> = vec![status.as_bytes(), &response.body[..]];
    push_headers(&mut fields, &response.headers);
    wire::call(1, &fields[..])?;
    match response.after {
        Some(after) => (after.work)(after.argument),
        None => Ok(()),
    }
}
