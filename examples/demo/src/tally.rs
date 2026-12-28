//! The votes, in one Durable Object. It keeps one short value, whatever anyone sends.

use crate::{failed, problem};
use std::time::UNIX_EPOCH;
use worker::{Error, Json, ObjectContext, Request, Response};

pub const CHOICES: [&str; 4] = ["api", "app", "jobs", "fun"];
/// Each vote writes a row, and Cloudflare's free plan has 100,000 of those a day for the whole account.
const MOST_A_DAY: i64 = 10_000;

/// GET gives the votes. POST to /CHOICE adds one first.
pub fn answer(object: &ObjectContext, request: Request) -> Response {
    match voted(object, &request) {
        Ok(response) => response,
        Err(error) => failed(&error),
    }
}

fn voted(object: &ObjectContext, request: &Request) -> Result<Response, Error> {
    let kept = match object.get("tally")? {
        Some(bytes) => Json::parse(&String::from_utf8_lossy(&bytes[..]))?,
        None => Json::Null,
    };
    let choice = if request.method == "POST" { request.path().trim_start_matches('/') } else { "" };
    let today = today();
    let mut votes_today = if number(&kept, "day") == today { number(&kept, "today") } else { 0 };
    if !choice.is_empty() {
        if votes_today >= MOST_A_DAY {
            return Ok(problem(429, "that is enough votes for today"));
        }
        votes_today = votes_today.saturating_add(1);
    }
    let mut votes = Vec::new();
    for name in CHOICES {
        let more = if name == choice { 1 } else { 0 };
        votes.push((name, Json::int(number(&kept, name).saturating_add(more))));
    }
    let shown = Json::object(votes.clone()).write();
    if !choice.is_empty() {
        votes.push(("day", Json::int(today)));
        votes.push(("today", Json::int(votes_today)));
        object.put("tally", Json::object(votes).write().as_bytes())?;
    }
    Ok(Response::json(200, &shown))
}

fn number(kept: &Json, name: &str) -> i64 {
    kept.get(name).and_then(|value| value.as_i64()).unwrap_or(0)
}

/// Days since 1970, in UTC, as Cloudflare counts its daily limits.
fn today() -> i64 {
    match UNIX_EPOCH.try_elapsed() {
        Ok(elapsed) => (elapsed.as_secs() / 86_400) as i64,
        Err(_) => 0,
    }
}

pub fn no_alarm(_object: &ObjectContext) -> Result<(), Error> {
    Ok(())
}
