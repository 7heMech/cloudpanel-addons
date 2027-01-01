// What only the DNS and Redirects pages do with a reply: show its review, and copy a nameserver.
async function postWithReview(path, body, opts) {
  clearDialogError(opts.errorClass);
  busy(true);
  try {
    const reply = await sendJson(path, body);
    if (reply.html) {
      repaintView(CLP_ROOT.getElementById(opts.rootId), reply.html);
      opts.onState(reply.data);
    }
    if (opts.from) opts.from.close();
    if (reply.data && reply.data.review) opts.onReview(reply.data.review, reply.data.notice);
    else if (reply.data && reply.data.notice) notify(reply.data.notice, 'ok');
    return reply;
  } catch (error) {
    const open = CLP_ROOT.querySelector('dialog[open]');
    if (open) showDialogError(open, error.message, opts.errorClass);
    else notify(error.message, 'error');
    return null;
  } finally {
    busy(false);
  }
}

function copyLiteral(text, label) {
  const what = label || text;
  if (!navigator.clipboard || !navigator.clipboard.writeText) return notify('Select ' + what + ' and copy it.', 'warn');
  navigator.clipboard.writeText(text).then(
    function () { notify(what + ' copied.', 'ok'); },
    function () { notify('Select ' + what + ' and copy it.', 'warn'); }
  );
}
