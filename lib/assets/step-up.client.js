// A change the gateway refused for want of a fresh second factor (call() in
// app-ui.client.js) opens this prompt, and is sent again once it is confirmed.
let clpStepUpPending = null;

function clpStepUp() {
  if (!clpStepUpPending) {
    clpStepUpPending = clpVerifySecondFactor('clp-step-up', (step, body) =>
      postJson('/addons/api/step-up/' + step, body, { 'X-CLP-Addons-CSRF': csrf() }))
      .finally(() => { clpStepUpPending = null; });
  }
  return clpStepUpPending;
}
