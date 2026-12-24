<?php
// Managed by clp-addons System Tweaks; rewritten by repair.
//
// CloudPanel writes these site settings into nginx vhosts without checking
// them, and nginx runs as root, so any panel account with a site could take the
// server (Full Disclosure 2026/Oct/14). This runs before CloudPanel on every
// panel request, as the pool's auto_prepend_file, and refuses such input.

(static function (): void {
    $refuse = static function (string $why): never {
        error_log('clp-addons vhost guard: refused ' . $why);
        http_response_code(403);
        header('Content-Type: text/html; charset=utf-8');
        header('Cache-Control: no-store');
        echo '<!doctype html><meta charset="utf-8"><title>Change refused</title><p>',
            htmlspecialchars($why, ENT_QUOTES, 'UTF-8'),
            '</p><p>Nothing was saved.</p>';
        exit;
    };

    // Shared session reader; pool-guard.ts inlines this single require into the installed file.
    $panelSession = static fn (): array|string => (require __DIR__ . '/panel-session.php')();
    $pdoOptions = [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]
        + (defined('Pdo\\Sqlite::ATTR_OPEN_FLAGS')
            ? [\Pdo\Sqlite::ATTR_OPEN_FLAGS => \Pdo\Sqlite::OPEN_READONLY]
            : [PDO::SQLITE_ATTR_OPEN_FLAGS => PDO::SQLITE_OPEN_READONLY]);

    // CloudPanel resolves /site/<domain>/database/user/edit/<user> globally by
    // username without checking that the database user belongs to <domain>, so
    // any account owning a site with a database can reset another site's
    // database password. Refuse any edit whose user does not belong to <domain>.
    $rawUri = $_SERVER['REQUEST_URI'] ?? '';
    if (is_string($rawUri)) {
        $uriPath = preg_replace('~\A[A-Za-z][A-Za-z0-9+.-]*://[^/?#]*~', '', substr($rawUri, 0, strcspn($rawUri, '?#')));
        $segments = [];
        foreach (explode('/', rawurldecode((string) $uriPath)) as $part) {
            if ($part === '' || $part === '.') continue;
            if ($part === '..') { array_pop($segments); continue; }
            $segments[] = $part;
        }
        while (isset($segments[0]) && strcasecmp($segments[0], 'index.php') === 0) array_shift($segments);
        if (count($segments) === 6
            && strcasecmp($segments[0], 'site') === 0
            && strcasecmp($segments[2], 'database') === 0
            && strcasecmp($segments[3], 'user') === 0
            && strcasecmp($segments[4], 'edit') === 0) {
            $attributes = $panelSession();
            // Fail closed before touching SQLite so unauthenticated, unreadable,
            // and pending-2FA requests neither bypass the check nor act as a
            // database-user oracle.
            if ($attributes === 'no panel session'
                || $attributes === 'the session holds no attributes'
                || (is_array($attributes) && !is_string($attributes['_security_main'] ?? null))) {
                header('Cache-Control: no-store');
                header('Location: /login', true, 302);
                exit;
            }
            if (!is_array($attributes)) {
                $refuse("that database user could not be checked ({$attributes})");
            }
            try {
                $query = (new PDO('sqlite:/home/clp/htdocs/app/data/db.sq3', null, null, $pdoOptions))
                    ->prepare('SELECT s.domain_name FROM database_user du JOIN "database" d ON d.id = du.database_id JOIN site s ON s.id = d.site_id WHERE du.user_name = ?');
                $query->execute([$segments[5]]);
                $owner = $query->fetchColumn();
            } catch (\Throwable) {
                $refuse('CloudPanel\'s database user table could not be read');
            }
            if (!is_string($owner) || $owner !== $segments[1]) {
                $refuse('that database user does not belong to this site');
            }
        }
        // CloudPanel's /site/<domain>/log-file-content joins logFile straight
        // into /home/<user>/logs/<service>/<logFile> for sudo tail without
        // basename() or containment checks, and /site/<domain>/load-logfiles
        // passes basename($service) (which keeps "..") to sudo ls. Restrict
        // methods so PUT/PATCH/DELETE form bodies cannot bypass $_POST, and
        // hold both routes to the two log services and a single safe filename.
        if (count($segments) === 3
            && strcasecmp($segments[0], 'site') === 0
            && (strcasecmp($segments[2], 'log-file-content') === 0
                || strcasecmp($segments[2], 'load-logfiles') === 0)) {
            $method = strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET'));
            if (!in_array($method, ['GET', 'HEAD', 'POST'], true)) {
                $refuse('the log request method is not allowed');
            }
            $isContent = strcasecmp($segments[2], 'log-file-content') === 0;
            foreach ([$_GET, $_POST] as $input) {
                if (array_key_exists('service', $input)) {
                    $service = $input['service'];
                    if (!is_string($service) || ($service !== '' && !in_array($service, ['nginx', 'php'], true))) {
                        $refuse('the log service is not valid');
                    }
                }
                if ($isContent && array_key_exists('logFile', $input)) {
                    $logFile = $input['logFile'];
                    if (!is_string($logFile)
                        || ($logFile !== '' && (preg_match('/\A[A-Za-z0-9_][A-Za-z0-9._-]{0,254}\z/', $logFile) !== 1 || str_contains($logFile, '..')))) {
                        $refuse('the log file name is not valid');
                    }
                }
            }
        }
    }

    if ($_POST !== []) {
        // Nginx refuses its whole configuration for two forms PHP accepts: seven groups before a "::", and 255.255.255.255 at the end.
        $ipv6 = static fn (string $value): bool => filter_var($value, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) !== false
            && preg_match('/\A(?:[^:]+:){7}:\z|:255\.255\.255\.255\z/', $value) !== 1;
        $ip = static function (string $value) use ($ipv6): bool {
            $parts = explode('/', $value);
            if (count($parts) > 2) return false;
            $v6 = str_contains($parts[0], ':');
            // Nginx takes this one IPv4 address for a mistake in allow and deny, with any range.
            if ($v6 ? !$ipv6($parts[0]) : (filter_var($parts[0], FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) === false || $parts[0] === '255.255.255.255')) return false;
            return count($parts) === 1
                || (preg_match('/\A[0-9]{1,3}\z/', $parts[1]) === 1 && (int) $parts[1] <= ($v6 ? 128 : 32));
        };
        $pattern = static fn (string $regex): \Closure => static fn (string $value): bool => preg_match($regex, $value) === 1;
        $port = static fn (string $value): bool => preg_match('/\A[0-9]{1,5}\z/', $value) === 1 && (int) $value >= 1 && (int) $value <= 65535;
        // No host name: nginx looks one up while loading, and refuses every site's configuration when one does not resolve.
        $varnishServer = static function (string $value) use ($ipv6, $port): bool {
            if (preg_match('/\A(?:\[([0-9A-Fa-f:.]+)\]|([A-Za-z0-9.]+))(?::([0-9]+))?\z/', trim($value, '/'), $match, PREG_UNMATCHED_AS_NULL) !== 1) return false;
            if (($match[3] ?? null) !== null && !$port($match[3])) return false;
            if ($match[1] !== null) return $ipv6($match[1]);
            return strtolower($match[2]) === 'localhost' || filter_var($match[2], FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false;
        };
        $url = $pattern('~\Ahttps?://[A-Za-z0-9._\~:/?\[\]@!&()*+,=%-]+\z~i');

        // form => field => [check, message]; CloudPanel names each form after its type.
        $rules = [
            // Empty serves htdocs itself; bytes above ASCII are UTF-8 and cannot spell nginx syntax.
            'site_domain_settings' => ['rootDirectory' => [static function (string $value): bool {
                if ($value === '') return true;
                if (strlen($value) > 255) return false;
                foreach (explode('/', rtrim($value, '/')) as $folder) {
                    if ($folder === '.' || $folder === '..' || preg_match('/\A[A-Za-z0-9._~@+\x80-\xFF-]+\z/', $folder) !== 1) return false;
                }
                return true;
            }, 'Root Directory may only hold folder names of letters, digits and . _ ~ @ + -, separated by /, and no . or .. folder.']],
            // The name lands in an unquoted regex, where a leading + would stop nginx loading.
            'site_blocked_bot' => ['name' => [$pattern('~\A[A-Za-z0-9 ._/:-]{1,125}\z~'),
                'A bot name may only use letters, digits, spaces and . _ / : -.']],
            'site_blocked_ip' => ['ip' => [$ip, 'Enter one IP address or CIDR range, such as 192.0.2.1 or 192.0.2.0/24.']],
            'site_basic_auth' => ['whitelistedIps' => [
                // CloudPanel trims each entry before it validates them.
                static fn (string $value): bool => $value === '' || !in_array(false, array_map(static fn (string $part): bool => $ip(trim($part)), explode(',', $value)), true),
                'Whitelisted IPs must be IP addresses or CIDR ranges separated by commas.']],
            // Inside nginx's quoted PHP_VALUE, where $ names an nginx variable.
            'site_php_settings' => ['additionalConfiguration' => [$pattern('/\A[^"\\\\{}$\x00-\x08\x0B\x0C\x0E-\x1F\x7F]*\z/'),
                'Additional configuration directives cannot contain double quotes, backslashes, braces or $.']],
            // CloudPanel trims slashes from it before it writes proxy_pass http://<server>;.
            'site_varnish_cache_settings' => ['server' => [$varnishServer,
                'The Varnish server must be an IP address or localhost, with an optional :port.']],
            'site_reverse_proxy_settings' => ['reverseProxyUrl' => [$url, 'The reverse proxy URL must be an http:// or https:// URL without spaces, quotes, semicolons, braces or $.']],
            'site_new_reverse_proxy' => ['reverseProxyUrl' => [$url, 'The reverse proxy URL must be an http:// or https:// URL without spaces, quotes, semicolons, braces or $.']],
            'site_nodejs_settings' => ['port' => [$port, 'The port must be a number from 1 to 65535.']],
            'site_python_settings' => ['port' => [$port, 'The port must be a number from 1 to 65535.']],
            'site_new_nodejs' => ['port' => [$port, 'The port must be a number from 1 to 65535.']],
            'site_new_python' => ['port' => [$port, 'The port must be a number from 1 to 65535.']],
        ];
        foreach ($rules as $form => $fields) {
            if (!array_key_exists($form, $_POST)) continue;
            if (!is_array($_POST[$form])) $refuse("a malformed {$form} form");
            foreach ($fields as $field => [$valid, $message]) {
                if (!array_key_exists($field, $_POST[$form])) continue;
                $value = $_POST[$form][$field];
                if (!is_string($value) || !$valid($value)) $refuse($message);
            }
        }
    }

    // CloudPanel fills these from a file or directory the site's own user can
    // write or replace with a symlink; each site's vhost names root-owned paths
    // in their place.
    foreach ([$_GET, $_POST] as $input) {
        $template = $input['vhost-template'] ?? null;
        if (!is_string($template)) continue;
        if (str_contains($template, '{{varnish_proxy_pass}}')) {
            $refuse('The Vhost cannot use {{varnish_proxy_pass}}, which CloudPanel fills from a file the site\'s own user can write. Keep the include line clp-addons put in its place.');
        }
        // nginx resolves `..` in a log path, and a relative one from its own
        // prefix, so a path with `..` is refused wherever it seems to lead.
        $homeLog = false;
        preg_match_all('~(?:\A|[;{}\s])(?:access_log|error_log)\s+[\'"]?([^\'"\s;{}]+)~', $template, $logPaths);
        foreach ($logPaths[1] as $path) {
            $collapsed = $path;
            do {
                $previous = $collapsed;
                $collapsed = str_replace(['//', '/./'], '/', $collapsed);
            } while ($collapsed !== $previous);
            if (preg_match('~(?:\A|/)\.\.(?:/|\z)~', $path) === 1 || preg_match('~\A/home(?:/|\z)~', $collapsed) === 1) $homeLog = true;
        }
        if (str_contains($template, '{{nginx_access_log}}') || str_contains($template, '{{nginx_error_log}}') || $homeLog) {
            $refuse('The Vhost cannot use {{nginx_access_log}}, {{nginx_error_log}} or log paths under /home or with .., which the site\'s own user can replace with a symlink. Keep the /var/log/clp-addons-nginx/ lines clp-addons put in their place.');
        }
    }

    // The Vhost editor and PageSpeed's settings are raw nginx config, so only an
    // administrator, who could change the server anyway, may save them.
    $raw = false;
    foreach ([$_GET, $_POST] as $input) {
        $raw = $raw || array_key_exists('vhost-template', $input) || array_key_exists('site_page_speed_settings', $input);
    }
    if (!$raw) return;

    // Why the request is not an active administrator's, or null when it is.
    $notAdministrator = static function () use ($panelSession, $pdoOptions): ?string {
        $attributes = $panelSession();
        if (is_string($attributes)) return $attributes;
        $token = $attributes['_security_main'] ?? null;
        $token = is_string($token) ? @unserialize($token, ['allowed_classes' => false, 'max_depth' => 32]) : null;
        // Symfony's token serializes as [firewall, [user, ...]].
        $state = is_object($token) ? (array) $token : [];
        $user = is_array($state[1] ?? null) ? ($state[1][0] ?? null) : null;
        $name = is_object($user) ? (((array) $user)["\0App\\Entity\\User\0userName"] ?? null) : null;
        if (!is_string($name) || $name === '') return 'the session holds no user this guard recognises';
        try {
            $query = (new PDO('sqlite:/home/clp/htdocs/app/data/db.sq3', null, null, $pdoOptions))
                ->prepare('SELECT role, status FROM user WHERE user_name = ?');
            $query->execute([$name]);
            $row = $query->fetch(PDO::FETCH_ASSOC);
        } catch (\Throwable) {
            return 'CloudPanel\'s user table could not be read';
        }
        return is_array($row) && $row['role'] === 'ROLE_ADMIN' && (int) $row['status'] === 1 ? null : "{$name} is not an active administrator";
    };
    $why = $notAdministrator();
    if ($why !== null) {
        $refuse("Only an administrator can save the Vhost editor or PageSpeed settings ({$why}). If you are one and this persists, switch off Block nginx config injection in Addons, System Tweaks until clp-addons is updated.");
    }
})();
