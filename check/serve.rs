//! `serve` for `rattle-cloudflare check`. The real one, in `events`, keeps the handler as a function pointer, and no contract can
//! say that a call through a pointer never panics. So this one takes the handler itself, calls it with a request that the host
//! gives, and sends its response in the same way. What comes after the answer isn't here.

use crate::events::send;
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

    pub fn run(self) {}
}
