//! What starts a program, and the handlers for it.

use crate::objects::{self, Class, ObjectContext};
use crate::json::Json;
use crate::queues::{self, Batch};
use crate::sockets::{Handlers, Socket, SocketMessage};
use crate::streams::{Body, Stream};
use crate::workflows::{self, Steps, WorkflowEvent};
use crate::{Error, Headers, Request, Response, Source, headers, push_headers, request, text, wire};

/// A Worker's handlers. `run` calls the one for the event that this program was started for.
pub struct Worker {
    fetch: Option<fn(Request) -> Response>,
    scheduled: Option<fn(Scheduled) -> Result<(), Error>>,
    queue: Option<fn(Batch) -> Result<(), Error>>,
    fetch_streamed: Option<fn(Request, Stream) -> Response>,
    email: Option<fn(Email) -> Result<(), Error>>,
    tail: Option<fn(Json) -> Result<(), Error>>,
    objects: Vec<Class>,
    workflows: Vec<workflows::Class>,
}

/// An email that came in. `Binding::email()` can forward it, reply to it or reject it.
pub struct Email {
    pub from: String,
    pub to: String,
    pub headers: Headers,
    /// The whole message, as it came.
    pub raw: Vec<u8>,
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
        Worker {
            fetch: None,
            scheduled: None,
            queue: None,
            fetch_streamed: None,
            email: None,
            tail: None,
            objects: Vec::new(),
            workflows: Vec::new(),
        }
    }

    pub fn fetch(mut self, handler: fn(Request) -> Response) -> Worker {
        self.fetch = Some(handler);
        self
    }

    /// In place of `fetch`, for bodies that are too large to hold: the request's body is empty, and comes as a stream.
    pub fn fetch_streamed(mut self, handler: fn(Request, Stream) -> Response) -> Worker {
        self.fetch_streamed = Some(handler);
        self
    }

    pub fn email(mut self, handler: fn(Email) -> Result<(), Error>) -> Worker {
        self.email = Some(handler);
        self
    }

    /// Takes the trace events of the Workers that this one is a Tail Worker of.
    pub fn tail(mut self, handler: fn(Json) -> Result<(), Error>) -> Worker {
        self.tail = Some(handler);
        self
    }

    /// A Workflow. What the handler gives is the instance's output. Name its class to the build too, with `--workflow`.
    pub fn workflow(mut self, class: &str, handler: fn(&Steps, WorkflowEvent) -> Result<Json, Error>) -> Worker {
        self.workflows.push(workflows::Class { name: String::from(class), handler });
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
        let streamed: &[&[u8]] = &["streamed".as_bytes()];
        let event = wire::call(0, if self.fetch_streamed.is_some() { streamed } else { &[] }).expect("the host gives the event");
        let mut event = event.unwrap_or(Vec::new()).into_iter();
        let kind = text(event.next());
        if kind == "fetch" {
            if let Some(handler) = self.fetch_streamed {
                let mut request = request(event);
                let body = Stream::new(text(Some(request.body)));
                request.body = Vec::new();
                return finish(respond(handler(request, body)));
            }
        }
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
            ("workflow", _, _, _) => workflows::run(&self.workflows, event),
            ("email", _, _, _) if self.email.is_some() => {
                let handler = self.email.expect("there is a handler");
                let from = text(event.next());
                let to = text(event.next());
                let raw = event.next().unwrap_or(Vec::new());
                handler(Email { from, to, headers: headers(event), raw })
            }
            ("tail", _, _, _) if self.tail.is_some() => match Json::parse(&text(event.next())) {
                Ok(events) => (self.tail.expect("there is a handler"))(events),
                Err(error) => Err(error),
            },
            _ => Err(Error(format!("this Worker has no handler for the event {kind}"))),
        };
        finish(result);
    }
}

fn finish(result: Result<(), Error>) {
    if let Err(error) = result {
        wire::call(22, &[error.0.as_bytes()]).expect("the host takes the error");
    }
}

pub(crate) fn respond(response: Response) -> Result<(), Error> {
    let status = response.status.to_string();
    let (operation, body) = match &response.source {
        Source::Bytes => (1, &response.body[..]),
        Source::Stream(stream) => (36, stream.id.as_bytes()),
        Source::Written(_, _) => (36, "".as_bytes()),
    };
    let mut fields: Vec<&[u8]> = vec![status.as_bytes(), body];
    push_headers(&mut fields, &response.headers);
    wire::call(operation, &fields[..])?;
    if let Source::Written(write, argument) = response.source {
        let body = Body::new();
        let written = write(&body, argument);
        body.end(&written)?;
        written?;
    }
    match response.after {
        Some(after) => (after.work)(after.argument),
        None => Ok(()),
    }
}
