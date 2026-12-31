/**
 * Where the ad pixel may run.
 *
 * The pixel reports each page it runs on, and each sign-up, to the ad account.
 * Run from a copy of the site on someone's own machine (a developer's, a test
 * lab's) it reported test sign-ups as real ones, and Meta gives no way to take
 * an event back. A setting in a local file is easy to leave out, so the pixel's
 * own script looks at the address first and does nothing on one that can never
 * be the real site.
 *
 * The rule is script text because it has to run inside the pixel's inline
 * script, before anything of Meta's is fetched. It holds no backslash, so it
 * reads the same inside a template string as it does here.
 */

/**
 * JavaScript, a function of a host name: true when the address is a local one.
 *  - a name with no dot in it (localhost, a machine's bare name);
 *  - an address in numbers (127.0.0.1, 192.168.1.20, [::1]);
 *  - a name with an ending kept for private use, which no site on the open web
 *    can have (.localhost, .local, .lan, .home, .internal, .test and the like).
 * Every other address counts as the real site, so a new domain needs no change
 * here.
 */
export const LOCAL_ADDRESS_JS =
  "function(h){h=String(h||'').toLowerCase().replace(/[.]+$/,'');" +
  "return h.indexOf('.')<0||h.charAt(0)=='['||/^[0-9.]+$/.test(h)||" +
  "/[.](localhost|local|localdomain|lan|home|corp|internal|test|example|invalid|arpa)$/.test(h)}";

/**
 * The pixel's inline script: Meta's standard snippet, the pixel started and a
 * page view reported, all of it only where the address is not a local one. On
 * a local address nothing is fetched and `window.fbq` is never defined, so
 * every `track()` in lib/analytics does nothing there.
 */
export function pixelScript(id: string): string {
  return `if(!(${LOCAL_ADDRESS_JS})(location.hostname)){!function(f,b,e,v,n,t,s)
{if(f.fbq)return;n=f.fbq=function(){n.callMethod?
n.callMethod.apply(n,arguments):n.queue.push(arguments)};
if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
n.queue=[];t=b.createElement(e);t.async=!0;
t.src=v;s=b.getElementsByTagName(e)[0];
s.parentNode.insertBefore(t,s)}(window, document,'script',
'https://connect.facebook.net/en_US/fbevents.js');
fbq('init', '${id}');
fbq('track', 'PageView');}`;
}
