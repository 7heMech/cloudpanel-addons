# Redirects

Redirects forwards a domain, or a single subdomain, to another address with a
301, 302, 307 or 308. It handles forwarding only: to keep mail at a redirected
domain, add the domain in DNS's **Sites** with **Add domain** and give it a Mail
role.

## Set up

1. Enable **Redirects** in Addons.
2. Optionally **Connect Cloudflare**, unless DNS or Firewall already did: the
   addons share connections, and one token serves them all. See
   [Set up](dns.md#set-up) in DNS for making it. A narrower token needs
   **DNS: Edit** and **Single Redirect: Edit** on the zones.
3. **Add redirect**: the domain, the address to send it to, the status, and
   whether to keep the path and the query string. A zone's apex also covers its
   `www`.
4. Press **Review and turn on Automatic**. Until then Redirects shows what it
   would change and writes nothing.

For a domain in a connected Cloudflare zone, Redirects writes a Single Redirect
rule and a proxied placeholder record, so visitors never reach this server. Any
other domain, or one set to **Stand-in site on this server**, is served by
a static stand-in site here with a Let's Encrypt certificate. Other addons leave
stand-ins out of their site lists, and Panel Tweaks hides them on CloudPanel's
Sites page.

**Find in Cloudflare** lists whole-host redirect rules already in your zones,
such as ones left by Terraform, and takes over the ones you select.

## Sites replace redirects

Creating a CloudPanel site at a redirect's domain replaces the redirect:
Redirects removes its Cloudflare rule, its placeholder records and its stand-in
site, at once when Automatic and after a review in Ask first. It never touches
the new site or any other DNS record.

Deleting a redirect always shows a review of the rule, records and stand-in it
removes.
