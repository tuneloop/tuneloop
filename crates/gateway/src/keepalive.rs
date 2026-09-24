use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use http_body::{Body, Frame};
use tokio::time::{Instant, Sleep};

/// Shorter than Claude Code's 20s stall indicator and the ingress idle timeout.
pub const PING_INTERVAL: Duration = Duration::from_secs(15);
const PING: Bytes = Bytes::from_static(b"event: ping\ndata: {\"type\":\"ping\"}\n\n");

/// Adds Anthropic SSE pings while an upstream streaming body is silent.
pub struct KeepAliveBody<B> {
    inner: Pin<Box<B>>,
    idle: Duration,
    timer: Pin<Box<Sleep>>,
    /// Passthrough bodies can end a transport read halfway through an SSE event.
    /// A ping can only be inserted at a complete event boundary.
    tail: Vec<u8>,
}

impl<B> KeepAliveBody<B> {
    pub fn new(inner: B, idle: Duration) -> Self {
        Self {
            inner: Box::pin(inner),
            idle,
            timer: Box::pin(tokio::time::sleep(idle)),
            tail: b"\n\n".to_vec(),
        }
    }

    fn at_event_boundary(&self) -> bool {
        self.tail.ends_with(b"\n\n")
            || self.tail.ends_with(b"\r\n\r\n")
            || self.tail.ends_with(b"\r\r")
    }
}

impl<B: Body<Data = Bytes>> Body for KeepAliveBody<B> {
    type Data = Bytes;
    type Error = B::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        let this = self.as_mut().get_mut();
        match this.inner.as_mut().poll_frame(cx) {
            Poll::Ready(Some(Ok(frame))) => {
                if let Some(data) = frame.data_ref() {
                    if data.len() >= 4 {
                        this.tail.clear();
                        this.tail.extend_from_slice(&data[data.len() - 4..]);
                    } else {
                        this.tail.extend_from_slice(data);
                        let excess = this.tail.len().saturating_sub(4);
                        this.tail.drain(..excess);
                    }
                }
                this.timer.as_mut().reset(Instant::now() + this.idle);
                Poll::Ready(Some(Ok(frame)))
            }
            Poll::Ready(frame) => Poll::Ready(frame),
            Poll::Pending => match this.timer.as_mut().poll(cx) {
                Poll::Ready(()) => {
                    this.timer.as_mut().reset(Instant::now() + this.idle);
                    if this.at_event_boundary() {
                        Poll::Ready(Some(Ok(Frame::data(PING))))
                    } else {
                        Poll::Pending
                    }
                }
                Poll::Pending => Poll::Pending,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt;

    #[tokio::test]
    async fn a_silent_upstream_still_sends_a_ping_to_the_client() {
        let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);
        let source = futures_util::stream::unfold(rx, |mut rx| async move {
            rx.recv()
                .await
                .map(|bytes| (Ok::<_, std::io::Error>(bytes), rx))
        });
        let mut body = KeepAliveBody::new(
            axum::body::Body::from_stream(source),
            Duration::from_millis(30),
        );

        tx.send(Bytes::from_static(b"event: message_start\ndata: {}\n\n"))
            .await
            .unwrap();
        let first = body.frame().await.unwrap().unwrap().into_data().unwrap();
        assert!(first.starts_with(b"event: message_start"));

        let ping = tokio::time::timeout(Duration::from_millis(150), body.frame())
            .await
            .expect("a silent stream must not strand the client")
            .unwrap()
            .unwrap()
            .into_data()
            .unwrap();
        assert_eq!(
            ping,
            Bytes::from_static(b"event: ping\ndata: {\"type\":\"ping\"}\n\n")
        );

        tx.send(Bytes::from_static(b"event: message_stop\ndata: {}\n\n"))
            .await
            .unwrap();
        let last = body.frame().await.unwrap().unwrap().into_data().unwrap();
        assert!(last.starts_with(b"event: message_stop"));
        drop(tx);
        assert!(body.frame().await.is_none());
    }

    #[tokio::test]
    async fn active_data_resets_the_ping_deadline_and_end_does_not_create_a_ping() {
        let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);
        let source = futures_util::stream::unfold(rx, |mut rx| async move {
            rx.recv()
                .await
                .map(|bytes| (Ok::<_, std::io::Error>(bytes), rx))
        });
        let mut body = KeepAliveBody::new(
            axum::body::Body::from_stream(source),
            Duration::from_millis(80),
        );

        tx.send(Bytes::from_static(b"event: message_start\ndata: {}\n\n"))
            .await
            .unwrap();
        assert!(body.frame().await.is_some());
        tokio::time::sleep(Duration::from_millis(55)).await;
        tx.send(Bytes::from_static(
            b"event: content_block_delta\ndata: {}\n\n",
        ))
        .await
        .unwrap();
        let data = body.frame().await.unwrap().unwrap().into_data().unwrap();
        assert!(data.starts_with(b"event: content_block_delta"));
        assert!(
            tokio::time::timeout(Duration::from_millis(45), body.frame())
                .await
                .is_err()
        );

        tx.send(Bytes::from_static(b"event: message_stop\ndata: {}\n\n"))
            .await
            .unwrap();
        drop(tx);
        assert!(body.frame().await.is_some());
        assert!(body.frame().await.is_none());
    }

    #[tokio::test]
    async fn a_ping_does_not_split_a_partial_sse_event() {
        let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);
        let source = futures_util::stream::unfold(rx, |mut rx| async move {
            rx.recv()
                .await
                .map(|bytes| (Ok::<_, std::io::Error>(bytes), rx))
        });
        let mut body = KeepAliveBody::new(
            axum::body::Body::from_stream(source),
            Duration::from_millis(30),
        );

        let partial = Bytes::from_static(b"event: content_block_delta\ndata: {\"type\":");
        tx.send(partial.clone()).await.unwrap();
        assert_eq!(
            body.frame().await.unwrap().unwrap().into_data().unwrap(),
            partial
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(70), body.frame())
                .await
                .is_err(),
            "a ping inside the unfinished data line would corrupt its JSON"
        );

        let completion = Bytes::from_static(b"\"content_block_delta\"}\n\n");
        tx.send(completion.clone()).await.unwrap();
        assert_eq!(
            body.frame().await.unwrap().unwrap().into_data().unwrap(),
            completion
        );
        let ping = tokio::time::timeout(Duration::from_millis(150), body.frame())
            .await
            .expect("pings resume after the frame boundary")
            .unwrap()
            .unwrap()
            .into_data()
            .unwrap();
        assert_eq!(
            ping,
            Bytes::from_static(b"event: ping\ndata: {\"type\":\"ping\"}\n\n")
        );
        drop(tx);
        assert!(body.frame().await.is_none());
    }

    #[tokio::test]
    async fn an_upstream_error_is_forwarded_not_replaced_by_a_ping() {
        let source = futures_util::stream::once(async {
            Err::<Bytes, std::io::Error>(std::io::Error::other("upstream closed"))
        });
        let mut body = KeepAliveBody::new(
            axum::body::Body::from_stream(source),
            Duration::from_millis(20),
        );
        assert!(body.frame().await.unwrap().is_err());
    }
}
