//! A parameterized query. Only the adapter sees the Hyperdrive connection string.
use worker::{Binding, Error, Json, Request, Response, serve};

fn main() {
    serve(handle);
}

fn lookup(name: &str) -> Result<Json, Error> {
    Binding::new("POSTGRES")
        .call("query", vec![Json::text("SELECT $1::text AS name, 6 * 7 AS answer"), Json::List(vec![Json::text(name)])])
        .json()
}

fn handle(request: Request) -> Response {
    if request.path() != "/lookup" || request.method != "POST" {
        return Response::text(404, "POST a name to /lookup");
    }
    match lookup(&String::from_utf8_lossy(&request.body[..])) {
        Ok(rows) => Response::json(200, &rows.write()),
        Err(_) => Response::text(502, "database unavailable"),
    }
}
