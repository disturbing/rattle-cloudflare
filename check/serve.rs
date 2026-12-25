//! `serve` for `rattle-cloudflare check`. The real one, in `events`, keeps the handler as a function pointer, and no contract can
//! say that a call through a pointer never panics. So this one takes the handler itself, calls it with a request that the host
//! gives, and sends its response in the same way. What comes after the answer isn't here.

use crate::events::send;
use crate::{Request, Response, request, wire};

pub fn serve<H: Fn(Request) -> Response>(handler: H) {
    if let Ok(event) = wire::call(0, &[]) {
        let mut event = event.unwrap_or(Vec::new()).into_iter();
        // The host starts a program only for an event that it has a handler for, but the proof doesn't need that.
        let _kind = event.next();
        let _ = send(&handler(request(event)));
    }
}
