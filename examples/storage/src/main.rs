//! Variables, R2 and D1.
//! GET /downloads/KEY streams an R2 object straight to the client.
//! GET /variables/NAME; GET, PUT and DELETE /files/KEY; POST /notes adds the body as a note, and GET /notes lists them.

use worker::{D1, Error, Kv, R2, Request, Response, Value, serve, variable};

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    match route(&request) {
        Ok(response) => response,
        Err(error) => Response::text(500, &error.0),
    }
}

fn route(request: &Request) -> Result<Response, Error> {
    if let Some(name) = request.path().strip_prefix("/variables/") {
        return Ok(match variable(name)? {
            Some(value) => Response::text(200, &value),
            None => Response::text(404, "not set"),
        });
    }
    if let Some(key) = request.path().strip_prefix("/files/") {
        return file(request, key);
    }
    if request.method == "GET" {
        if let Some(key) = request.path().strip_prefix("/downloads/") {
            let Some(object) = R2::new("FILES").get_streamed(key)? else {
                return Ok(Response::text(404, "no such file"));
            };
            let kind = if object.content_type.is_empty() { "application/octet-stream" } else { object.content_type.as_str() };
            return Ok(Response::stream(200, kind, object.body));
        }
    }
    match (request.method.as_str(), request.path()) {
        ("POST", "/notes") => add(request),
        ("GET", "/notes") => list(),
        ("GET", "/values") => values(),
        ("GET", "/keys") => keys(),
        ("GET", "/range") => Ok(match R2::new("FILES").get_range("range/abc", 2, 3)? {
            Some(object) => Response::new(200, "text/plain", object.body),
            None => Response::text(404, "no such file"),
        }),
        ("POST", "/both-notes") => {
            // The body is NULL if the request's is empty, which the table refuses.
            let last = if request.body.is_empty() { Value::Null } else { Value::Text(String::from("last")) };
            let insert = "INSERT INTO notes (id, body) VALUES (?, ?)";
            D1::new("DB").batch(&[
                (insert, vec![Value::Integer(100), Value::Text(String::from("first"))]),
                (insert, vec![Value::Integer(101), last]),
            ])?;
            Ok(Response::text(201, "added"))
        }
        ("GET", "/too-large") => {
            D1::new("DB").query("SELECT ?", &[Value::Integer(i64::MAX)])?;
            Ok(Response::text(200, "accepted"))
        }
        _ => Ok(Response::text(404, "no such page")),
    }
}

fn file(request: &Request, key: &str) -> Result<Response, Error> {
    let files = R2::new("FILES");
    match request.method.as_str() {
        "PUT" => {
            let mut content_type = "";
            for (name, value) in request.headers.iter() {
                if name == "content-type" {
                    content_type = value.as_str();
                }
            }
            files.put(key, &request.body[..], content_type)?;
            Ok(Response::text(201, "stored"))
        }
        "DELETE" => {
            files.delete(key)?;
            Ok(Response::text(200, "deleted"))
        }
        _ => Ok(match files.get(key)? {
            Some(object) => Response::new(200, &object.content_type, object.body),
            None => Response::text(404, "no such file"),
        }),
    }
}

fn add(request: &Request) -> Result<Response, Error> {
    let body = String::from_utf8_lossy(&request.body[..]).into_owned();
    let changed = D1::new("DB").execute("INSERT INTO notes (body) VALUES (?)", &[Value::Text(body)])?;
    Ok(Response::text(201, &format!("{changed}")))
}

fn list() -> Result<Response, Error> {
    let found = D1::new("DB").query("SELECT id, body FROM notes ORDER BY id", &[])?;
    let mut out = found.columns.join(",");
    for row in found.rows.iter() {
        if let (Some(Value::Integer(id)), Some(Value::Text(body))) = (row.first(), row.get(1)) {
            out.push_str(&format!("\n{id},{body}"));
        }
    }
    Ok(Response::text(200, &out))
}

/// Sends a value of each kind to D1, and says whether each came back the same.
fn values() -> Result<Response, Error> {
    let sent = [
        Value::Null,
        Value::Integer(-9007199254740991),
        Value::Real(-0.1),
        Value::Text(String::from("caf\u{e9}")),
        Value::Blob(vec![0, 255, 128]),
    ];
    let found = D1::new("DB").query("SELECT ?, ?, ?, ?, ?", &sent)?;
    let same = found.rows.len() == 1 && found.rows[0][..] == sent[..];
    Ok(Response::text(200, if same { "same" } else { "different" }))
}

/// How many keys start with `many/` in R2 and in KV, over all the pages of each list, and how many pages.
fn keys() -> Result<Response, Error> {
    let (files, users) = (R2::new("FILES"), Kv::new("USERS"));
    let mut out = String::new();
    for is_kv in [false, true] {
        let (mut count, mut pages, mut cursor) = (0usize, 0usize, String::new());
        loop {
            let found = if is_kv { users.list("many/", &cursor)? } else { files.list("many/", &cursor)? };
            count = count.checked_add(found.keys.len()).ok_or_else(|| Error(String::from("too many keys")))?;
            pages = pages.checked_add(1).ok_or_else(|| Error(String::from("too many pages")))?;
            cursor = found.cursor;
            if cursor.is_empty() {
                break;
            }
        }
        out.push_str(&format!("{count} in {pages};"));
    }
    Ok(Response::text(200, &out))
}
