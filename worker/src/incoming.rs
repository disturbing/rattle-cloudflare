//! Event data shared by runtime dispatch and source checks.

use crate::{Fields, Headers, Request, Stream, headers, request, text};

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

pub(crate) fn streamed(fields: Fields) -> (Request, Stream) {
    let mut request = request(fields);
    let body = Stream::new(text(Some(request.body)));
    request.body = Vec::new();
    (request, body)
}

pub(crate) fn scheduled(mut fields: Fields) -> Scheduled {
    let cron = text(fields.next());
    let time = text(fields.next()).parse::<u64>().unwrap_or(0);
    Scheduled { cron, time }
}

pub(crate) fn email(mut fields: Fields) -> Email {
    let from = text(fields.next());
    let to = text(fields.next());
    let raw = fields.next().unwrap_or(Vec::new());
    Email { from, to, headers: headers(fields), raw }
}
