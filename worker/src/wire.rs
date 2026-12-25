//! One call to the host, and its reply, over descriptor 3.

use crate::Error;
use std::io;

const CHANNEL: u32 = 3;

/// The reply's fields, or `None` if what was asked for is absent.
pub fn call(operation: u8, fields: &[&[u8]]) -> Result<Option<Vec<Vec<u8>>>, Error> {
    let message = encode(operation, fields);
    if io::write_all(CHANNEL, &message[..]).is_err() {
        return Err(broken());
    }
    let mut prefix = [0u8; 4];
    fill(&mut prefix)?;
    let mut reply = vec![0u8; u32::from_le_bytes(prefix) as usize];
    fill(&mut reply[..])?;
    decode(&reply[..])
}

/// Makes calls that `encode` wrote at the same time. The replies are in the calls' order.
pub fn call_all(calls: &Vec<Vec<u8>>) -> Result<Vec<Result<Option<Vec<Vec<u8>>>, Error>>, Error> {
    let mut fields: Vec<&[u8]> = Vec::new();
    for call in calls.iter() {
        fields.push(&call[..]);
    }
    let mut replies = Vec::new();
    for reply in call(21, &fields[..])?.unwrap_or(Vec::new()).iter() {
        // Each has its own size in front.
        replies.push(if reply.len() < 4 { Err(broken()) } else { decode(&reply[4..]) });
    }
    Ok(replies)
}

pub fn encode(operation: u8, fields: &[&[u8]]) -> Vec<u8> {
    let mut size = 1;
    for field in fields.iter() {
        // The same slice can be there many times, so nothing bounds the sum.
        size = field.len().saturating_add(4).saturating_add(size);
    }
    let mut message = Vec::with_capacity(size.saturating_add(4));
    message.extend_from_slice(&(size as u32).to_le_bytes());
    message.push(operation);
    for field in fields.iter() {
        message.extend_from_slice(&(field.len() as u32).to_le_bytes());
        message.extend_from_slice(field);
    }
    message
}

/// A reply without its size.
fn decode(reply: &[u8]) -> Result<Option<Vec<Vec<u8>>>, Error> {
    if reply.is_empty() {
        return Err(broken());
    }
    let mut parts = Vec::new();
    let mut rest = &reply[1..];
    while !rest.is_empty() {
        let Some((size, after)) = rest.split_first_chunk::<4>() else { return Err(broken()) };
        let Some((part, after)) = after.split_at_checked(u32::from_le_bytes(*size) as usize) else { return Err(broken()) };
        parts.push(part.to_vec());
        rest = after;
    }
    match reply[0] {
        0 => Ok(Some(parts)),
        1 => Ok(None),
        _ => Err(Error(crate::text(parts.into_iter().next()))),
    }
}

fn fill(buffer: &mut [u8]) -> Result<(), Error> {
    let mut at = 0;
    while at < buffer.len() {
        match io::read(CHANNEL, &mut buffer[at..]) {
            Ok(count) if count > 0 => at += count,
            _ => return Err(broken()),
        }
    }
    Ok(())
}

fn broken() -> Error {
    Error(String::from("the host closed the channel"))
}
