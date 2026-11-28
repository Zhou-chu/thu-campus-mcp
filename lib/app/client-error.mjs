/** 畸形 HTTP 请求：能写就回一个最小 400，然后断开，避免把 socket 挂在半开状态。 */
export function refuseMalformedRequest(_error, socket) {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
}
