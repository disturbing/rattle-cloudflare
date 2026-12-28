//! What starts a program, and the handlers for it.

use crate::bindings::Answer;
use crate::dispatch;
use crate::objects::{Class, ObjectContext};
use crate::json::Json;
use crate::later;
use crate::queues::{self, Batch};
use crate::rpc::{Arguments, Method, ObjectMethod};
use crate::sockets::{Handlers, Socket, SocketMessage};
use crate::streams::{Body, Connection, Stream, connection};
use crate::workflows::{self, Steps, WorkflowEvent};
use crate::{Email, Error, Request, Response, Scheduled, Source, incoming, push_headers, request, text, wire};

/// A Worker's handlers. `run` calls the one for the event that this program was started for.
pub struct Worker {
    fetch: Option<fn(Request) -> Response>,
    scheduled: Option<fn(Scheduled) -> Result<(), Error>>,
    queue: Option<fn(Batch) -> Result<(), Error>>,
    fetch_streamed: Option<fn(Request, Stream) -> Response>,
    connect: Option<fn(Connection) -> Result<(), Error>>,
    email: Option<fn(Email) -> Result<(), Error>>,
    tail_stream: Option<fn(Json) -> Result<(), Error>>,
    tail: Option<fn(Json) -> Result<(), Error>>,
    objects: Vec<Class>,
    workflows: Vec<workflows::Class>,
    methods: Vec<Method>,
    object_methods: Vec<ObjectMethod>,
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
            connect: None,
            email: None,
            tail_stream: None,
            tail: None,
            objects: Vec::new(),
            workflows: Vec::new(),
            methods: Vec::new(),
            object_methods: Vec::new(),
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

    /// Serve a connection forwarded over a service binding or by Spectrum.
    pub fn connect(mut self, handler: fn(Connection) -> Result<(), Error>) -> Worker {
        self.connect = Some(handler);
        self
    }

    pub fn email(mut self, handler: fn(Email) -> Result<(), Error>) -> Worker {
        self.email = Some(handler);
        self
    }

    /// Receives the onset and each subsequent trace event separately.
    pub fn tail_stream(mut self, handler: fn(Json) -> Result<(), Error>) -> Worker {
        self.tail_stream = Some(handler);
        self
    }

    /// Takes the trace events of the Workers that this one is a Tail Worker of.
    pub fn tail(mut self, handler: fn(Json) -> Result<(), Error>) -> Worker {
        self.tail = Some(handler);
        self
    }

    /// A Workflow. What the handler gives is the instance's output. Name its class to the build too, with `--workflow`.
    pub fn workflow(mut self, class: &str, handler: fn(&Steps, WorkflowEvent) -> Result<Json, Error>) -> Worker {
        self.workflows.push(workflows::Class { name: String::from(class), handler, rollback: None });
        self
    }

    /// The rollback handler is called separately for each opted-in step.
    pub fn workflow_with_rollback(
        mut self,
        class: &str,
        handler: fn(&Steps, WorkflowEvent) -> Result<Json, Error>,
        rollback: fn(workflows::Rollback) -> Result<(), Error>,
    ) -> Worker {
        self.workflows.push(workflows::Class { name: String::from(class), handler, rollback: Some(rollback) });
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

    /// A method that Workers with a service binding to this one can call. The entrypoint is `default`, or the name that their
    /// binding has as its `entrypoint`. Name it to the build too, with `--entrypoint`. An error reaches the caller as its message.
    pub fn method(mut self, entrypoint: &str, name: &str, handler: fn(Arguments) -> Result<Answer, Error>) -> Worker {
        self.methods.push(Method { class: String::from(entrypoint), name: String::from(name), handler, references: false });
        self
    }

    /// Accept top-level RPC references for forwarding with Answer::Reference.
    pub fn method_with_references(mut self, entrypoint: &str, name: &str, handler: fn(Arguments) -> Result<Answer, Error>) -> Worker {
        self.methods.push(Method { class: String::from(entrypoint), name: String::from(name), handler, references: true });
        self
    }

    /// A method of a Durable Object, for whoever has its binding. Name its class to the build too, with `--object`.
    pub fn object_method(
        mut self,
        class: &str,
        name: &str,
        handler: fn(&ObjectContext, Arguments) -> Result<Answer, Error>,
    ) -> Worker {
        self.object_methods.push(ObjectMethod { class: String::from(class), name: String::from(name), handler });
        self
    }

    pub fn run(self) {
        // An error is told at once, as a caller may wait for it. What comes after the answer can't change it.
        if let Err(error) = self.handle() {
            wire::call(22, &[error.0.as_bytes()]).expect("the host takes the error");
        }
        later::run();
    }

    fn handle(self) -> Result<(), Error> {
        let streamed: &[&[u8]] = &["streamed".as_bytes()];
        let event = wire::call(0, if self.fetch_streamed.is_some() { streamed } else { &[] }).expect("the host gives the event");
        let mut event = event.unwrap_or(Vec::new()).into_iter();
        let kind = text(event.next());
        if kind == "fetch" {
            if let Some(handler) = self.fetch_streamed {
                let (request, body) = incoming::streamed(event);
                return respond(handler(request, body));
            }
        }
        match (kind.as_str(), self.fetch, self.scheduled, self.queue) {
            ("fetch", Some(handler), _, _) => {
                respond(handler(request(event)))
            }
            ("scheduled", _, Some(handler), _) => {
                handler(incoming::scheduled(event))
            }
            ("queue", _, _, Some(handler)) => handler(queues::batch(event)),
            ("object", _, _, _) => dispatch::objects(&self.objects, &self.object_methods, event),
            ("rpc", _, _, _) => dispatch::rpc(&self.methods, event),
            ("rollback", _, _, _) => dispatch::rollback(&self.workflows, event),
            ("workflow", _, _, _) => dispatch::workflows(&self.workflows, event),
            ("connect", _, _, _) => match self.connect {
                Some(handler) => handler(connection(event)),
                None => Err(Error(String::from("this Worker has no connect handler"))),
            },
            ("email", _, _, _) if self.email.is_some() => {
                let handler = self.email.expect("there is a handler");
                handler(incoming::email(event))
            }
            ("tailStream", _, _, _) => match self.tail_stream {
                Some(handler) => handler(Json::parse(&text(event.next()))?),
                None => Err(Error(String::from("this Worker has no streaming tail handler"))),
            },
            ("tail", _, _, _) if self.tail.is_some() => match Json::parse(&text(event.next())) {
                Ok(events) => (self.tail.expect("there is a handler"))(events),
                Err(error) => Err(error),
            },
            _ => Err(Error(format!("this Worker has no handler for the event {kind}"))),
        }
    }
}

/// Sends a response, without the parts that its functions write.
pub(crate) fn send(response: &Response) -> Result<(), Error> {
    let status = response.status.to_string();
    let (operation, body) = match &response.source {
        Source::Bytes => (1, &response.body[..]),
        Source::Stream(stream) => (36, stream.id.as_bytes()),
        Source::Written(_, _) => (36, "".as_bytes()),
    };
    let mut fields: Vec<&[u8]> = vec![status.as_bytes(), body];
    push_headers(&mut fields, &response.headers);
    wire::call(operation, &fields[..])?;
    Ok(())
}

pub(crate) fn respond(response: Response) -> Result<(), Error> {
    send(&response)?;
    // Before the body is written, as that fails once the client is gone.
    for job in response.after.into_iter() {
        later::add(job);
    }
    if let Source::Written(write, argument) = response.source {
        let body = Body::new();
        let written = write(&body, argument);
        body.end(&written)?;
        written?;
    }
    Ok(())
}
