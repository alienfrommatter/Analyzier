<?php

/**
 * File: WebsiteHealthController.php
 * Service: cp.hivenest.co.za (Client Portal)
 * Purpose: "Website Health" pages -- the client's website grade (F to SSS),
 *   what to fix, Google's numbers and Website Watch, from the Analyzer.
 * Talks to: AnalyzerApiClient, website-health/index view.
 *
 * Routes (add to routes/web.php inside the authenticated group):
 *   GET  /website-health            index
 *   POST /website-health/activate   activate   (dashboard widget button)
 *   POST /website-health/check      check      (check a website now)
 *   POST /website-health/watch      watch      (switch Website Watch on/off)
 *   POST /website-health/task       task       (add a problem to the organisation's CRM task list)
 *
 * Security: organisation always from the logged-in user; every POST checks
 * the double-submit CSRF token; site ids are integers and the Analyzer
 * scopes them to the organisation again on its side.
 */

namespace HiveNest\Portal\Controllers;

use HiveNest\Portal\Http\Request;
use HiveNest\Portal\Http\Response;
use HiveNest\Portal\Services\AnalyzerApiClient;

class WebsiteHealthController extends Controller
{
    private function analyzer(): AnalyzerApiClient
    {
        return new AnalyzerApiClient($this->app->getLogger());
    }

    public function index(Request $request): Response
    {
        $org = $this->getCurrentOrganisationId();
        if ($org === null) {
            return $this->redirect('/login');
        }
        return $this->page($org, (int)($request->getQueryParams()['site'] ?? 0));
    }

    public function activate(Request $request): Response
    {
        $org = $this->getCurrentOrganisationId();
        if ($org === null || !$this->validateCsrf($request)) {
            return $this->error('Your session has expired. Please refresh the page and try again.', 419);
        }
        $this->analyzer()->activate($org);
        return $this->redirect('/website-health');
    }

    public function check(Request $request): Response
    {
        $org = $this->getCurrentOrganisationId();
        if ($org === null || !$this->validateCsrf($request)) {
            return $this->error('Your session has expired. Please refresh the page and try again.', 419);
        }
        $url = trim((string)($request->getBodyParams()['url'] ?? ''));
        $this->analyzer()->activate($org);
        $res = $this->analyzer()->runCheck($org, $url);
        if (!$res['ok']) {
            return $this->page($org, 0, ['type' => 'danger', 'message' => $res['message']]);
        }
        return $this->page($org, (int)($res['data']['site_id'] ?? 0), ['type' => 'success', 'message' => 'Your website has been checked. Here is your new report.']);
    }

    public function watch(Request $request): Response
    {
        $org = $this->getCurrentOrganisationId();
        if ($org === null || !$this->validateCsrf($request)) {
            return $this->error('Your session has expired. Please refresh the page and try again.', 419);
        }
        $p = $request->getBodyParams();
        $siteId = (int)($p['site_id'] ?? 0);
        $res = $this->analyzer()->setWatch($org, $siteId, ($p['on'] ?? '') === '1', (string)($p['frequency'] ?? 'weekly'));
        $notice = $res['ok']
            ? ['type' => 'success', 'message' => ($p['on'] ?? '') === '1' ? 'Website Watch is on. We will tell you straight away if something goes wrong.' : 'Website Watch is off.']
            : ['type' => 'warning', 'message' => $res['message']];
        return $this->page($org, $siteId, $notice);
    }

    /** Loads everything the page needs and renders it. */
    /**
     * Adds one problem to the organisation's task list in CRM, as the signed-in person:
     * their Core session goes to the Analyzer, which asks CRM. CRM decides whether they
     * may (Core permission and approval policy) and the Analyzer passes its reason on.
     */
    public function task(Request $request): Response
    {
        $org = $this->getCurrentOrganisationId();
        $session = $this->getAuth()->getSessionToken();
        if ($org === null || $session === null || !$this->validateCsrf($request)) {
            return $this->error('Your session has expired. Please refresh the page and try again.', 419);
        }
        $p = $request->getBodyParams();
        $siteId = (int)($p['site_id'] ?? 0);
        $check = (string)($p['check'] ?? '');
        if ($siteId <= 0 || !preg_match('/^[a-z0-9._-]{1,64}$/', $check)) {
            return $this->page($org, $siteId, ['type' => 'warning', 'message' => 'We could not tell which problem to add. Please try again.']);
        }
        $res = $this->analyzer()->addToTaskList($org, $siteId, $check, $session);
        if ($res['ok']) {
            $notice = empty($res['data']['created'])
                ? ['type' => 'success', 'message' => 'This problem is already on your task list.']
                : ['type' => 'success', 'message' => 'Added to your task list.'];
        } else {
            $notice = ['type' => 'warning', 'message' => $res['message']];
        }
        return $this->page($org, $siteId, $notice);
    }

    private function page(string $org, int $siteId, ?array $notice = null): Response
    {
        $api = $this->analyzer();
        $sitesRes = $api->sites($org);
        $sites = $sitesRes['data']['sites'] ?? [];
        if ($siteId === 0 && $sites) {
            $siteId = (int)$sites[0]['id'];
        }
        $detail = null;
        $alerts = [];
        if ($siteId > 0) {
            $r = $api->siteReport($org, $siteId);
            $detail = $r['ok'] ? $r['data'] : null;
            $a = $api->alerts($org, $siteId);
            $alerts = $a['ok'] ? array_slice($a['data']['alerts'] ?? [], 0, 10) : [];
        }
        return $this->render('website-health/index', [
            'sites' => $sites,
            'siteId' => $siteId,
            'detail' => $detail,
            'alerts' => $alerts,
            'allowance' => $sitesRes['data']['allowance'] ?? null,
            'unavailable' => !$sitesRes['ok'] ? $sitesRes['message'] : null,
            'notice' => $notice,
        ]);
    }
}
