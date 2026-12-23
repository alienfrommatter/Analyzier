<?php

/**
 * File: AnalyzerApiClient.php
 * Service: cp.hivenest.co.za (Client Portal)
 * Purpose: Client for the HiveNest Analyzer API (/api/v2) -- website grade,
 *   reports, Website Watch and the client's Analyzer package.
 * Talks to: Analyzer (analyzer.hivenest.local), WebsiteHealthController,
 *   DashboardController.
 *
 * Why this does not extend ApiClient: ApiClient retries every failed call
 * 3 times and times out after 10s. A website check takes 20-60s, so a
 * retry would start several checks, and retries would also swallow the
 * plain "you have used your free checks" answer (HTTP 402). This client
 * makes one attempt, waits long enough for a check, and returns the
 * Analyzer's status and plain message so the page can show it.
 *
 * Security: the portal's Core service key (hnsp_...) from env (ANALYZER_SERVICE_TOKEN, scopes
 * analyzer:read:report analyzer:write:scan analyzer:write:plan). The org id
 * always comes from the logged-in user, never from the request. "Add to our
 * task list" also sends the person's Core session, because CRM acts for people.
 */

declare(strict_types=1);

namespace HiveNest\Portal\Services;

use Psr\Log\LoggerInterface;

class AnalyzerApiClient
{
    private const READ_TIMEOUT = 10;
    private const CHECK_TIMEOUT = 150;   // a full website check
    private const TASK_TIMEOUT = 25;     // the Analyzer allows CRM 15 s; wait longer, so a slow CRM isn't shown as a failure

    private string $baseUrl;
    private string $token;

    public function __construct(
        private readonly LoggerInterface $logger,
        ?string $baseUrl = null,
        ?string $serviceToken = null
    ) {
        $this->baseUrl = rtrim($baseUrl ?? ($_ENV['ANALYZER_API_BASE_URL'] ?? 'https://analyzer.hivenest.local/api/v2'), '/');
        $this->token = $serviceToken ?? ($_ENV['ANALYZER_SERVICE_TOKEN'] ?? '');
    }

    public function widget(string $org): array
    {
        return $this->send('GET', '/orgs/' . rawurlencode($org) . '/widget');
    }

    public function activate(string $org): array
    {
        return $this->send('POST', '/orgs/' . rawurlencode($org) . '/activate');
    }

    public function sites(string $org): array
    {
        return $this->send('GET', '/orgs/' . rawurlencode($org) . '/sites');
    }

    public function siteReport(string $org, int $siteId): array
    {
        return $this->send('GET', '/orgs/' . rawurlencode($org) . "/sites/{$siteId}/report");
    }

    public function runCheck(string $org, string $url): array
    {
        return $this->send('POST', '/orgs/' . rawurlencode($org) . '/scans', ['url' => $url], self::CHECK_TIMEOUT);
    }

    public function setWatch(string $org, int $siteId, bool $on, string $frequency): array
    {
        return $this->send('PUT', '/orgs/' . rawurlencode($org) . "/sites/{$siteId}/watch", ['on' => $on, 'frequency' => $frequency]);
    }

    /**
     * "Add to our task list": the Analyzer makes a CRM task for this problem as the
     * signed-in person (CRM only creates tasks for people), so their Core session goes
     * with it. $org must be the Core organisation id. Safe to repeat: a problem is
     * added once (200 with created=false the second time).
     */
    public function addToTaskList(string $org, int $siteId, string $checkId, string $coreSession): array
    {
        return $this->send(
            'POST',
            '/orgs/' . rawurlencode($org) . "/sites/{$siteId}/findings/" . rawurlencode($checkId) . '/crm-task',
            [],
            self::TASK_TIMEOUT,
            ['X-Core-User-Session: ' . $coreSession]
        );
    }

    public function alerts(string $org, int $siteId): array
    {
        return $this->send('GET', '/orgs/' . rawurlencode($org) . "/sites/{$siteId}/alerts");
    }

    /** Tell the Analyzer which package the organisation has (call on every package change). */
    public function setPackage(string $org, ?string $package, ?string $expiresAt = null): array
    {
        return $this->send('PUT', '/orgs/' . rawurlencode($org) . '/plan', ['package' => $package, 'expires_at' => $expiresAt]);
    }

    /** A website was built/published for this organisation: the Analyzer runs a free first check. */
    public function sitePublished(string $org, string $url, ?string $siteRef = null, string $kind = 'business', ?string $name = null): array
    {
        return $this->send('POST', '/events/site-published', ['org' => $org, 'url' => $url, 'site_ref' => $siteRef, 'kind' => $kind, 'display_name' => $name]);
    }

    /**
     * @return array{ok:bool, status:int, data:array, message:string}
     *         message is the Analyzer's plain-language text, safe to show.
     */
    private function send(string $method, string $path, array $body = [], int $timeout = self::READ_TIMEOUT, array $extraHeaders = []): array
    {
        if ($this->token === '') {
            return ['ok' => false, 'status' => 0, 'data' => [], 'message' => 'Website Health is not set up yet.'];
        }
        $ch = curl_init($this->baseUrl . $path);
        $opts = [
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => $timeout,
            CURLOPT_CONNECTTIMEOUT => 5,
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_HTTPHEADER => array_merge([
                'Authorization: Bearer ' . $this->token,
                'Accept: application/json',
                'Content-Type: application/json',
                'User-Agent: HiveNest-Portal/1.0',
            ], $extraHeaders),
        ];
        if ($method !== 'GET') {
            $opts[CURLOPT_POSTFIELDS] = json_encode($body);
        }
        curl_setopt_array($ch, $opts);
        $raw = curl_exec($ch);
        $status = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $err = curl_error($ch);
        curl_close($ch);

        $data = is_string($raw) ? (json_decode($raw, true) ?? []) : [];
        if ($err !== '' || $status === 0 || $status >= 500) {
            $this->logger->warning('Analyzer API unavailable', ['path' => $path, 'status' => $status, 'error' => $err]);
            return ['ok' => false, 'status' => $status, 'data' => [], 'message' => 'We could not reach Website Health right now. Please try again in a few minutes.'];
        }
        $ok = $status >= 200 && $status < 300;
        return ['ok' => $ok, 'status' => $status, 'data' => $data, 'message' => $ok ? '' : (string)($data['message'] ?? 'Something went wrong. Please try again.')];
    }
}
