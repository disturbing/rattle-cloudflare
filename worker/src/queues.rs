//! Queues: sending messages, and taking them.

use crate::{Error, Fields, text, wire};

/// A queue to send to, by the name of its binding.
pub struct Queue {
    binding: String,
}

impl Queue {
    pub fn new(binding: &str) -> Queue {
        Queue { binding: String::from(binding) }
    }

    pub fn send(&self, body: &[u8]) -> Result<(), Error> {
        wire::call(19, &[self.binding.as_bytes(), "bytes".as_bytes(), body])?;
        Ok(())
    }

    pub fn send_text(&self, body: &str) -> Result<(), Error> {
        wire::call(19, &[self.binding.as_bytes(), "text".as_bytes(), body.as_bytes()])?;
        Ok(())
    }
}

pub struct Batch {
    pub queue: String,
    pub messages: Vec<Message>,
}

pub struct Message {
    index: usize,
    pub id: String,
    /// How many times it has been sent, this one included.
    pub attempts: u32,
    /// A message that was sent as JSON is given as its text.
    pub body: Vec<u8>,
}

impl Message {
    /// Says that this message is done, so that it isn't sent again if a later one fails the batch.
    pub fn ack(&self) -> Result<(), Error> {
        wire::call(50, &[self.index.to_string().as_bytes()])?;
        Ok(())
    }

    /// Asks for this message again, after at least so many seconds.
    pub fn retry(&self, seconds: u32) -> Result<(), Error> {
        wire::call(20, &[self.index.to_string().as_bytes(), seconds.to_string().as_bytes()])?;
        Ok(())
    }
}

pub(crate) fn batch(mut event: Fields) -> Batch {
    let queue = text(event.next());
    let mut messages = Vec::new();
    while let Some(id) = event.next() {
        let attempts = text(event.next()).parse::<u32>().unwrap_or(1);
        let body = event.next().unwrap_or(Vec::new());
        messages.push(Message { index: messages.len(), id: text(Some(id)), attempts, body });
    }
    Batch { queue, messages }
}
