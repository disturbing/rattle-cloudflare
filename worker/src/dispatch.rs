//! Calls through stored function pointers. The source checker calls concrete
//! handlers directly instead, so this runtime routing stays outside its proof.
use crate::events::respond;
use crate::objects::{Class, ObjectContext};
use crate::rpc::{Method, ObjectMethod, arguments};
use crate::sockets::{Handlers, Socket, SocketMessage};
use crate::workflows::{self, Rollback, Steps, WorkflowEvent};
use crate::{Answer, Error, Fields, Json, request, text, wire};

pub(crate) fn objects(classes: &Vec<Class>, methods: &Vec<ObjectMethod>, mut event: Fields) -> Result<(), Error> {
    let class = text(event.next());
    let context = ObjectContext { name: text(event.next()) };
    let kind = text(event.next());
    if kind == "rpc" {
        return run_object(methods, &class, &context, event);
    }
    for candidate in classes.iter() {
        if candidate.name == class {
            if kind == "alarm" {
                return (candidate.alarm)(&context);
            }
            if kind == "fetch" {
                return respond((candidate.fetch)(&context, request(event)));
            }
            return match &candidate.sockets {
                Some(handlers) => socket(handlers, &context, kind.as_str(), event),
                None => Err(Error(format!("{class} has no handlers for WebSockets"))),
            };
        }
    }
    Err(Error(format!("this Worker has no Durable Object {class}")))
}

fn socket(handlers: &Handlers, object: &ObjectContext, kind: &str, mut event: Fields) -> Result<(), Error> {
    let socket = Socket::new(text(event.next()));
    if kind == "close" {
        let code = text(event.next()).parse::<u16>().unwrap_or(1006);
        return (handlers.close)(object, &socket, code, &text(event.next()));
    }
    let is_text = text(event.next()) == "text";
    let data = event.next().unwrap_or(Vec::new());
    let message = if is_text { SocketMessage::Text(text(Some(data))) } else { SocketMessage::Binary(data) };
    (handlers.message)(object, &socket, message)
}

pub(crate) fn rpc(methods: &Vec<Method>, mut event: Fields) -> Result<(), Error> {
    let class = text(event.next());
    let name = text(event.next());
    for method in methods.iter() {
        if method.class == class && method.name == name {
            return finish((method.handler)(arguments(event, method.references)?)?);
        }
    }
    Err(Error(format!("{class} has no method {name}")))
}

fn run_object(methods: &Vec<ObjectMethod>, class: &str, context: &ObjectContext, mut event: Fields) -> Result<(), Error> {
    let name = text(event.next());
    for method in methods.iter() {
        if method.class == class && method.name == name {
            return finish((method.handler)(context, arguments(event, false)?)?);
        }
    }
    Err(Error(format!("{class} has no method {name}")))
}

pub(crate) fn workflows(classes: &Vec<workflows::Class>, mut event: Fields) -> Result<(), Error> {
    let class = text(event.next());
    let id = text(event.next());
    let time = text(event.next()).parse::<u64>().unwrap_or(0);
    let parameters = Json::parse(&text(event.next()))?;
    for candidate in classes.iter() {
        if candidate.name == class {
            let output = (candidate.handler)(&Steps { class, can_rollback: candidate.rollback.is_some() }, WorkflowEvent { id, time, parameters })?;
            wire::call(46, &[output.write().as_bytes()])?;
            return Ok(());
        }
    }
    Err(Error(format!("this Worker has no Workflow {class}")))
}

pub(crate) fn rollback(classes: &Vec<workflows::Class>, mut event: Fields) -> Result<(), Error> {
    let class = text(event.next());
    let id = text(event.next());
    let step = text(event.next());
    let error = text(event.next());
    let output = event.next().map(|bytes| text(Some(bytes)));
    for candidate in classes.iter() {
        if candidate.name == class {
            if let Some(handler) = candidate.rollback {
                return handler(Rollback { id, step, output, error });
            }
        }
    }
    Err(Error(format!("no rollback handler for Workflow {class}")))
}

fn finish(answer: Answer) -> Result<(), Error> {
    match answer {
        Answer::Reference(index) => wire::call(48, &["reference".as_bytes(), index.to_string().as_bytes()])?,
        Answer::Json(value) => wire::call(48, &["json".as_bytes(), value.write().as_bytes()])?,
        Answer::JsonWithBytes(value, blobs) => {
            let json = value.write();
            let mut fields: Vec<&[u8]> = vec!["json-bytes".as_bytes(), json.as_bytes()];
            for blob in blobs.iter() {
                fields.push(&blob[..]);
            }
            wire::call(48, &fields[..])?
        }
        Answer::Bytes(bytes) => wire::call(48, &["bytes".as_bytes(), &bytes[..]])?,
        Answer::Stream(stream) => wire::call(48, &["stream".as_bytes(), stream.id.as_bytes()])?,
        Answer::Response(response) => return respond(response),
    };
    Ok(())
}
