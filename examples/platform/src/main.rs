//! The rest of the platform: AI and AI Gateway, a Workflow, streams, TCP, WebSockets, the cache, rate limits, email and tail
//! events, and other bindings by the names of their methods.

use worker::{
    Ai, Answer, Binding, Body, Cache, Connection, Dispatch, Email, Error, Headers, Json, Kv, RateLimit, Request, Response, Retries, Rollback, Service,
    SocketMessage, StepError, Steps, Stream, Tcp, WebSocket, Worker, WorkerLoader, WorkflowEvent, Workflows, fetch_streamed,
};

fn main() {
    Worker::new()
        .fetch_streamed(handle)
        .connect(echo)
        .email(receive)
        .tail(watch)
        .tail_stream(trace)
        .workflow_with_rollback("Order", order, release)
        .run();
}

// Echo binary data to the forwarding Worker, preserving each chunk.
fn echo(connection: Connection) -> Result<(), Error> {
    while let Some(bytes) = connection.socket.read()? {
        connection.socket.write(&bytes[..])?;
    }
    Ok(())
}

fn handle(request: Request, body: Stream) -> Response {
    match route(request, body) {
        Ok(response) => response,
        Err(error) => Response::text(500, &error.0),
    }
}

fn whole(body: Stream) -> Result<Vec<u8>, Error> {
    let mut all = Vec::new();
    while let Some(part) = body.next()? {
        all.extend_from_slice(&part[..]);
    }
    Ok(all)
}

fn whole_text(body: Stream) -> Result<String, Error> {
    Ok(String::from_utf8_lossy(&whole(body)?[..]).into_owned())
}

fn json(value: &Json) -> Response {
    Response::json(200, &value.write())
}

fn route(request: Request, body: Stream) -> Result<Response, Error> {
    let path = String::from(request.path());
    if let Some(rest) = path.strip_prefix("/orders/") {
        return orders(&request.method, rest, body);
    }
    Ok(match path.as_str() {
        // Only opt in on a public route that the origin can serve by itself.
        "/public" if request.method == "GET" => {
            worker::pass_through_on_exception()?;
            Response::text(200, "served by the Worker")
        }
        "/json" => json(&Json::parse(&whole_text(body)?)?),
        "/count" => {
            let mut parts = 0usize;
            let mut bytes = 0usize;
            while let Some(part) = body.next()? {
                parts = parts.saturating_add(1);
                bytes = bytes.checked_add(part.len()).ok_or_else(|| Error(String::from("too many bytes")))?;
            }
            Response::text(200, &format!("{bytes} {}", parts > 1))
        }
        "/html" => {
            let page = body.remove_html(".draft")?.replace_html_text("h1", "Rattle <Workers> & friends")?;
            Response::stream(200, "text/html; charset=utf-8", page)
        }
        "/echo" => Response::stream(200, "application/octet-stream", body),
        "/written" => Response::written(200, "text/plain", write_lines, "line".as_bytes().to_vec()),
        "/broken" => Response::written(200, "text/plain", break_off, Vec::new()),
        "/proxy" => {
            let reply = fetch_streamed(&Request::get("https://upstream.example/slow"))?;
            Response::stream(reply.status, "text/plain", reply.body)
        }
        "/ai" => json(&answer(Ai::new("AI").run("@cf/test/echo", prompt(whole_text(body)?), Some("trial"))?)?),
        "/ai-stream" => {
            let input = Json::object(vec![("prompt", Json::text("go")), ("stream", Json::Bool(true))]);
            Response::stream(200, "text/event-stream", Ai::new("AI").run_streamed("@cf/test/echo", input, None)?)
        }
        "/gateway" => {
            let query = Json::object(vec![("provider", Json::text("workers-ai")), ("endpoint", Json::text("x"))]);
            let url = Ai::new("AI").gateway("trial").call("getUrl", vec![Json::text("openai")]).json()?;
            let answered = Ai::new("AI").gateway("trial").call("run", vec![query]).json()?;
            json(&Json::List(vec![url, answered]))
        }
        "/bytes" => {
            let image = Json::object(vec![("$bytes", Json::int(0))]);
            match Binding::new("AI").call("reverse", vec![image]).blob(whole(body)?).send()? {
                Answer::Bytes(bytes) => Response::new(200, "application/octet-stream", bytes),
                _ => Response::text(500, "not bytes"),
            }
        }
        "/no-method" => json(&Binding::new("LIMIT").call("nothing", Vec::new()).json()?),
        "/no-binding" => json(&Binding::new("toString").call("call", Vec::new()).json()?),
        "/limit" => Response::text(200, if RateLimit::new("LIMIT").allows("someone")? { "allowed" } else { "over" }),
        "/cache" => {
            let cache = Cache::new();
            let before = cache.get("https://cache.example/a")?.is_some();
            let mut kept = Response::text(200, "kept");
            kept.headers.push((String::from("cache-control"), String::from("max-age=60")));
            cache.put("https://cache.example/a", &kept)?;
            let found = match cache.get("https://cache.example/a")? {
                Some(response) => String::from_utf8_lossy(&response.body[..]).into_owned(),
                None => String::from("nothing"),
            };
            Response::text(200, &format!("{before} {found} {}", cache.delete("https://cache.example/a")?))
        }
        "/version" => json(&Binding::new("VERSION").get("id").json()?),
        "/point" => {
            let point = Json::object(vec![("blobs", Json::List(vec![Json::text("a")])), ("doubles", Json::List(vec![Json::int(1)]))]);
            json(&Binding::new("POINTS").call("writeDataPoint", vec![point]).json()?)
        }
        "/child" => {
            let source = "export default { async fetch(request, env) {
                return new Response(await request.arrayBuffer(), {
                    status: 201, headers: { 'x-visibility': 'SEEN' in env ? 'inherited' : 'isolated' }
                });
            }};";
            let mut child = Request::get("https://child.example/");
            child.method = String::from("POST");
            child.body = whole(body)?;
            WorkerLoader::new("LOADER").fetch("2026-12-17", source, &child)?
        }
        "/asset" => Service::new("ASSETS").fetch(&Request::get("https://assets.example/hello.txt"))?,
        "/dispatch" => Dispatch::new("TENANTS").fetch("one", &request)?,
        "/tcp" => {
            let tcp = Tcp::connect(&whole_text(body)?, false)?;
            tcp.write("ping".as_bytes())?;
            tcp.finish()?;
            let mut all = Vec::new();
            while let Some(part) = tcp.read()? {
                all.extend_from_slice(&part[..]);
            }
            Response::new(200, "text/plain", all)
        }
        "/socket" => Response::websocket().then(converse, WebSocket::accept()?.keep()),
        "/socket-client" => {
            let socket = WebSocket::connect(&whole_text(body)?, &Headers::new())?;
            socket.send_text("hi")?;
            let heard = match socket.receive()? {
                Some(SocketMessage::Text(text)) => text,
                _ => String::from("nothing"),
            };
            socket.close(1000, "done")?;
            Response::text(200, &heard)
        }
        _ => Response::text(404, "no such page"),
    })
}

fn prompt(text: String) -> Json {
    Json::object(vec![("prompt", Json::Text(text))])
}

fn answer(answer: Answer) -> Result<Json, Error> {
    match answer {
        Answer::Json(value) => Ok(value),
        _ => Err(Error(String::from("not JSON"))),
    }
}

fn write_lines(body: &Body, argument: Vec<u8>) -> Result<(), Error> {
    let prefix = String::from_utf8_lossy(&argument[..]).into_owned();
    for number in 0..3 {
        body.write(format!("{prefix} {number}\n").as_bytes())?;
    }
    Ok(())
}

fn break_off(body: &Body, _argument: Vec<u8>) -> Result<(), Error> {
    body.write("half".as_bytes())?;
    Err(Error(String::from("no more")))
}

fn converse(argument: Vec<u8>) -> Result<(), Error> {
    let socket = WebSocket::kept(argument);
    while let Some(message) = socket.receive()? {
        match message {
            SocketMessage::Text(text) if text == "bye" => return socket.close(3000, "bye"),
            SocketMessage::Text(text) => socket.send_text(&format!("you said {text}"))?,
            SocketMessage::Binary(bytes) => socket.send(&bytes[..])?,
        }
    }
    Ok(())
}

/// POST starts an order, GET gives its status, and PUT pays it.
fn orders(method: &str, id: &str, body: Stream) -> Result<Response, Error> {
    let orders = Workflows::new("ORDERS");
    Ok(match method {
        "POST" => Response::text(201, &orders.create(Some(id), Json::parse(&whole_text(body)?)?)?),
        "PUT" => {
            orders.send_event(id, "paid", Json::parse(&whole_text(body)?)?)?;
            Response::text(200, "sent")
        }
        _ => json(&orders.status(id)?),
    })
}

fn release(action: Rollback) -> Result<(), Error> {
    if action.step == "hold" {
        if let Some(receipt) = action.output {
            Kv::new("SEEN").put(&format!("released:{}", action.id), receipt.as_bytes())?;
        }
    }
    Ok(())
}

fn order(steps: &Steps, event: WorkflowEvent) -> Result<Json, Error> {
    let seen = Kv::new("SEEN");
    let tries = format!("tries:{}", event.id);
    let retries = Retries { limit: 3, delay_ms: 1, exponential: false };
    // Fails the first time, so the engine has to call the work again.
    let reserved = steps.run_with("reserve", retries, || {
        let before = match seen.get(&tries) {
            Ok(Some(bytes)) => bytes.len(),
            Ok(None) => 0,
            Err(error) => return Err(StepError::Retry(error.0)),
        };
        let attempt = before.checked_add(1).ok_or_else(|| StepError::Stop(String::from("too many attempts")))?;
        if let Err(error) = seen.put(&tries, &vec![b'x'; attempt][..]) {
            return Err(StepError::Retry(error.0));
        }
        if before == 0 { Err(StepError::Retry(String::from("busy"))) } else { Ok(format!("reserved on try {attempt}")) }
    })?;
    steps.run_with_rollback("hold", || Ok(format!("receipt:{}", event.id)))?;
    if event.parameters.get("refuse").is_some() {
        steps.run("refuse", || Err(StepError::Stop(String::from("refused"))))?;
    }
    steps.sleep("rest", 1)?;
    let paid = steps.wait_for_event("payment", "paid", 60000)?;
    Ok(Json::object(vec![("item", event.parameters), ("reserved", Json::Text(reserved)), ("paid", paid)]))
}

fn receive(email: Email) -> Result<(), Error> {
    if email.from == "spam@example.com" {
        Binding::email().call("setReject", vec![Json::text("no spam")]).json()?;
        return Ok(());
    }
    Kv::new("SEEN").put(&format!("email:{}", email.to), &email.raw[..])
}

fn trace(record: Json) -> Result<(), Error> {
    let kind = record.get("event").and_then(|event| event.get("type")).and_then(|name| name.as_text());
    if let Some(name) = kind {
        if name == "onset" || name == "outcome" {
            if let Some(id) = record.get("invocationId").and_then(|value| value.as_text()) {
                Kv::new("SEEN").put(&format!("trace:{name}"), id.as_bytes())?;
            }
        }
    }
    Ok(())
}

fn watch(events: Json) -> Result<(), Error> {
    let script = match events.at(0) {
        Some(first) => match first.get("scriptName") {
            Some(name) => name.write(),
            None => String::from("none"),
        },
        None => String::from("empty"),
    };
    Kv::new("SEEN").put("tail", script.as_bytes())
}
