//! `serve` for `rattle-cloudflare check`. The real one, in `events`, keeps the handler as a function pointer, and no contract can
//! say that a call through a pointer never panics. So this one takes the handler itself, calls it with a request that the host
//! gives, and sends its response in the same way. What comes after the answer isn't here.

use crate::events::send;
use crate::{Answer, Arguments, ObjectContext, Rollback, Socket, SocketMessage, Steps, WorkflowEvent, rpc};
use crate::{Batch, Email, Error, Fields, Json, Request, Response, Scheduled, Stream, incoming, queues, request, text, wire};

pub fn serve<H: Fn(Request) -> Response>(handler: H) {
    if let Ok(event) = wire::call(0, &[]) {
        let mut event = event.unwrap_or(Vec::new()).into_iter();
        // The host starts a program only for an event that it has a handler for, but the proof doesn't need that.
        let _kind = event.next();
        let _ = send(&handler(request(event)));
    }
}

/// Each registration is checked independently with arbitrary host fields.
/// Calling the concrete function here keeps its contract, which is lost when
/// the runtime stores a function pointer. No event ordering is assumed.
pub struct Worker {}

fn fields() -> Fields {
    let mut event = wire::call(0, &[]).ok().flatten().unwrap_or(Vec::new()).into_iter();
    let _kind = event.next();
    event
}

impl Worker {
    pub fn new() -> Worker {
        Worker {}
    }

    pub fn fetch<H: Fn(Request) -> Response>(self, handler: H) -> Worker {
        let _ = send(&handler(request(fields())));
        self
    }

    pub fn fetch_streamed<H: Fn(Request, Stream) -> Response>(self, handler: H) -> Worker {
        let (request, stream) = incoming::streamed(fields());
        let _ = send(&handler(request, stream));
        self
    }

    pub fn scheduled<H: Fn(Scheduled) -> Result<(), Error>>(self, handler: H) -> Worker {
        let _ = handler(incoming::scheduled(fields()));
        self
    }

    pub fn queue<H: Fn(Batch) -> Result<(), Error>>(self, handler: H) -> Worker {
        let _ = handler(queues::batch(fields()));
        self
    }

    pub fn connect<H: Fn(crate::Connection) -> Result<(), Error>>(self, handler: H) -> Worker {
        let _ = handler(crate::streams::connection(fields()));
        self
    }

    pub fn email<H: Fn(Email) -> Result<(), Error>>(self, handler: H) -> Worker {
        let _ = handler(incoming::email(fields()));
        self
    }

    pub fn tail_stream<H: Fn(Json) -> Result<(), Error>>(self, handler: H) -> Worker {
        self.tail(handler)
    }

    pub fn tail<H: Fn(Json) -> Result<(), Error>>(self, handler: H) -> Worker {
        if let Ok(events) = Json::parse(&text(fields().next())) {
            let _ = handler(events);
        }
        self
    }

    pub fn object<F: Fn(&ObjectContext, Request) -> Response, A: Fn(&ObjectContext) -> Result<(), Error>>(
        self, _class: &str, fetch: F, alarm: A,
    ) -> Worker {
        let context = ObjectContext { name: text(fields().next()) };
        let _ = send(&fetch(&context, request(fields())));
        let _ = alarm(&context);
        self
    }

    pub fn websocket<M: Fn(&ObjectContext, &Socket, SocketMessage) -> Result<(), Error>, C: Fn(&ObjectContext, &Socket, u16, &str) -> Result<(), Error>>(
        self, _class: &str, message: M, close: C,
    ) -> Worker {
        let context = ObjectContext { name: text(fields().next()) };
        let socket = Socket::new(text(fields().next()));
        let _ = message(&context, &socket, SocketMessage::Text(text(fields().next())));
        let _ = message(&context, &socket, SocketMessage::Binary(fields().next().unwrap_or(Vec::new())));
        let code = text(fields().next()).parse::<u16>().unwrap_or(1006);
        let _ = close(&context, &socket, code, &text(fields().next()));
        self
    }

    pub fn method<H: Fn(Arguments) -> Result<Answer, Error>>(self, _class: &str, _name: &str, handler: H) -> Worker {
        if let Ok(args) = rpc::arguments(fields(), false) {
            let _ = handler(args);
        }
        self
    }

    pub fn method_with_references<H: Fn(Arguments) -> Result<Answer, Error>>(self, _class: &str, _name: &str, handler: H) -> Worker {
        if let Ok(args) = rpc::arguments(fields(), true) {
            let _ = handler(args);
        }
        self
    }

    pub fn object_method<H: Fn(&ObjectContext, Arguments) -> Result<Answer, Error>>(self, _class: &str, _name: &str, handler: H) -> Worker {
        let context = ObjectContext { name: text(fields().next()) };
        if let Ok(args) = rpc::arguments(fields(), false) {
            let _ = handler(&context, args);
        }
        self
    }

    fn flow<H: Fn(&Steps, WorkflowEvent) -> Result<Json, Error>>(self, class: &str, handler: H, can_rollback: bool) -> Worker {
        let steps = Steps { class: String::from(class), can_rollback };
        let mut event = fields();
        let id = text(event.next());
        let time = text(event.next()).parse::<u64>().unwrap_or(0);
        if let Ok(parameters) = Json::parse(&text(event.next())) {
            let _ = handler(&steps, WorkflowEvent { id, time, parameters });
        }
        self
    }

    pub fn workflow<H: Fn(&Steps, WorkflowEvent) -> Result<Json, Error>>(self, class: &str, handler: H) -> Worker {
        self.flow(class, handler, false)
    }

    pub fn workflow_with_rollback<H: Fn(&Steps, WorkflowEvent) -> Result<Json, Error>, R: Fn(Rollback) -> Result<(), Error>>(
        self, class: &str, handler: H, rollback: R,
    ) -> Worker {
        let mut event = fields();
        let id = text(event.next());
        let step = text(event.next());
        let error = text(event.next());
        let output = event.next().map(|bytes| text(Some(bytes)));
        let _ = rollback(Rollback { id, step, error, output });
        self.flow(class, handler, true)
    }

    pub fn run(self) {}
}

/// Verify the job on the supplied argument. Scheduling and executing it
/// after the response are properties of runtime dispatch.
pub fn wait_until<H: Fn(Vec<u8>) -> Result<(), Error>>(work: H, argument: Vec<u8>) {
    let _ = work(argument);
}
