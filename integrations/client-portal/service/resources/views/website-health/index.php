<?php
/**
 * Website Health page (drop-in for the client portal).
 * Shows the Analyzer report for the client's website in plain words:
 * the grade (F to SSS), what to fix first, Google's own numbers and
 * Website Watch. Free clients see hints; paid clients see exact faults
 * page by page. The paywall is applied by the Analyzer, not here: this
 * view only shows what the API sent.
 *
 * Rendered by: WebsiteHealthController::page()
 *
 * @var array       $sites       sites with latest grade
 * @var int         $siteId      selected site
 * @var array|null  $detail      site report payload (site, report, history, watch, watch_options, allowance, crm)
 * @var array       $alerts      latest Website Watch alerts
 * @var array|null  $allowance   scans used/left
 * @var string|null $unavailable message when the Analyzer cannot be reached
 * @var array|null  $notice      ['type' => success|warning|danger, 'message' => ...]
 * @var string      $csrfToken   double-submit CSRF token
 *
 * Security: every value from the API is escaped with $e(); forms carry _token;
 * links to the client's own pages open with rel="noopener noreferrer nofollow".
 */

$navigation = [
    ['path' => '/', 'label' => 'Dashboard', 'icon' => 'tachometer-alt'],
    ['path' => '/website-health', 'label' => 'Website Health', 'icon' => 'heartbeat'],
    ['path' => '/services', 'label' => 'Services', 'icon' => 'cogs'],
    ['path' => '/domains', 'label' => 'Domains', 'icon' => 'globe'],
    ['path' => '/hosting', 'label' => 'Hosting', 'icon' => 'server'],
    ['path' => '/email', 'label' => 'Email', 'icon' => 'envelope'],
    ['path' => '/ssl', 'label' => 'SSL', 'icon' => 'shield-alt'],
    ['path' => '/support', 'label' => 'Support', 'icon' => 'headset'],
    ['path' => '/billing', 'label' => 'Billing', 'icon' => 'credit-card'],
];
$currentPath = $_SERVER['REQUEST_URI'] ?? '/website-health';
$title = 'Website Health - HiveNest';

$e = static fn($v): string => htmlspecialchars((string)($v ?? ''), ENT_QUOTES, 'UTF-8');
$gradeClass = static fn(?string $g): string => 'wh-grade-' . (strtolower(preg_replace('/[^A-Za-z]/', '', (string)$g)) ?: 'none');
$date = static function ($ts): string {
    $t = $ts ? strtotime((string)$ts . ' UTC') : false;
    return $t ? date('j M Y, H:i', $t) : 'Not yet';
};
$plural = static fn(int $n, string $word): string => $n . ' ' . $word . ($n === 1 ? '' : 's');
$freqWords = ['hourly' => 'Every hour', 'daily' => 'Every day', 'weekly' => 'Every week'];
$priorityBadge = ['Fix now' => 'danger', 'Important' => 'warning'];

$sites = $sites ?? [];
$alerts = $alerts ?? [];
$detail = $detail ?? null;
$report = $detail['report'] ?? null;
$watch = $detail['watch'] ?? null;
$allowance = $detail['allowance'] ?? ($allowance ?? null);
$paid = ($allowance['plan'] ?? 'free') === 'paid';
$token = $csrfToken ?? '';
// CRM task list: offered only when the Analyzer has CRM connected; tasks = check id => CRM task id.
$crm = $detail['crm'] ?? ['enabled' => false, 'tasks' => []];

ob_start();
?>
<link rel="stylesheet" href="/css/website-health.css">

<div class="page-header">
    <div class="page-header-content">
        <h1><i class="fas fa-heartbeat"></i> Website Health</h1>
        <p>How good your website is, what is holding it back, and what to fix first.</p>
    </div>
</div>

<?php if (!empty($notice)): ?>
<div class="card wh-notice wh-notice-<?= $e($notice['type'] ?? 'info') ?>" role="status">
    <div class="card-body"><?= $e($notice['message'] ?? '') ?></div>
</div>
<?php endif; ?>

<?php if (!empty($unavailable)): ?>
<div class="card wh-notice wh-notice-warning" role="alert">
    <div class="card-body">Website Health is not available right now. Please try again in a few minutes.</div>
</div>
<?php endif; ?>

<!-- Check a website -->
<div class="card">
    <div class="card-body">
        <form method="post" action="/website-health/check" class="wh-check-form">
            <input type="hidden" name="_token" value="<?= $e($token) ?>">
            <label for="wh-url">Website address</label>
            <div class="wh-check-row">
                <input id="wh-url" name="url" type="url" required maxlength="2048"
                       placeholder="https://www.yourbusiness.co.za"
                       value="<?= $e($detail['site']['url'] ?? '') ?>">
                <button type="submit" class="btn btn-primary"><i class="fas fa-search"></i> Check my website</button>
            </div>
            <p class="wh-muted">
                <?php if ($allowance === null): ?>
                    A check takes up to two minutes.
                <?php elseif ($paid): ?>
                    Your plan: unlimited checks. A check takes up to two minutes.
                <?php else: ?>
                    Free plan: <?= (int)$allowance['left'] ?> of <?= (int)$allowance['limit'] ?> checks left<?= ($allowance['period'] ?? '') === 'month' ? ' this month' : '' ?>.
                    A check takes up to two minutes.
                <?php endif; ?>
            </p>
        </form>

        <?php if (count($sites) > 1): ?>
        <nav class="wh-site-tabs" aria-label="Your websites">
            <?php foreach ($sites as $s): ?>
                <a href="/website-health?site=<?= (int)$s['id'] ?>" class="<?= (int)$s['id'] === (int)$siteId ? 'active' : '' ?>">
                    <?= $e(parse_url((string)$s['url'], PHP_URL_HOST) ?: $s['url']) ?>
                    <?php if (!empty($s['grade'])): ?><span class="wh-chip <?= $gradeClass($s['grade']) ?>"><?= $e($s['grade']) ?></span><?php endif; ?>
                </a>
            <?php endforeach; ?>
        </nav>
        <?php endif; ?>
    </div>
</div>

<?php if (!$sites && empty($unavailable)): ?>
<div class="card"><div class="card-body">
    <h3>Get a report on your current website standing</h3>
    <p>Type your website address above and press <strong>Check my website</strong>. We look at speed, Google, AI search,
       words, pictures, design, ease of use, safety and how well your site sells your services, then give it a grade from F to SSS.</p>
</div></div>
<?php endif; ?>

<?php if ($detail && !$report): ?>
<div class="card"><div class="card-body">
    <p>This website has not been checked yet. Press <strong>Check my website</strong> above.</p>
</div></div>
<?php endif; ?>

<?php if ($report): ?>

<?php if (!empty($report['warning_hacked'])): ?>
<div class="card wh-notice wh-notice-danger" role="alert"><div class="card-body">
    <strong>Your website may have been hacked.</strong> We found code or links that should not be there.
    Contact support straight away.
</div></div>
<?php elseif (empty($report['website_could_be_opened'])): ?>
<div class="card wh-notice wh-notice-danger" role="alert"><div class="card-body">
    <strong>We could not open your website.</strong> Visitors may not be able to see it either.
</div></div>
<?php endif; ?>

<!-- Grade -->
<div class="row">
    <div class="col-md-4">
        <div class="card wh-grade-card">
            <div class="card-body">
                <div class="wh-grade <?= $gradeClass($report['grade']) ?>" aria-label="Grade <?= $e($report['grade']) ?>"><?= $e($report['grade']) ?></div>
                <p class="wh-points"><strong><?= (int)$report['points'] ?></strong> out of <?= (int)$report['max_points'] ?> points</p>
                <p><?= $e($report['grade_meaning']) ?></p>
                <p class="wh-muted">Checked <?= $e($date($report['checked_at'])) ?> &middot; <?= $e($plural((int)$report['pages_checked'], 'page')) ?> looked at</p>
            </div>
        </div>
    </div>
    <div class="col-md-8">
        <div class="card">
            <div class="card-body">
                <h3>Problems found</h3>
                <div class="wh-counts">
                    <div><span class="badge badge-danger"><?= (int)$report['problem_counts']['fix_now'] ?></span> Fix now</div>
                    <div><span class="badge badge-warning"><?= (int)$report['problem_counts']['important'] ?></span> Important</div>
                    <div><span class="badge badge-info"><?= (int)$report['problem_counts']['should_fix'] ?></span> Should fix</div>
                    <div><span class="badge badge-info"><?= (int)$report['problem_counts']['nice_to_fix'] ?></span> Nice to fix</div>
                    <div><span class="badge badge-success"><?= (int)$report['problem_counts']['passed'] ?></span> Passed</div>
                </div>
                <?php if (!empty($report['why_not_higher'])): ?>
                <h4>Why your grade is not higher</h4>
                <ul class="wh-list">
                    <?php foreach ($report['why_not_higher'] as $reason): ?><li><?= $e($reason) ?></li><?php endforeach; ?>
                </ul>
                <?php endif; ?>
                <details class="wh-scale">
                    <summary>How grades work</summary>
                    <p class="wh-muted">We are strict on purpose: one serious problem holds the whole grade back, even if everything else is good.</p>
                    <ul class="wh-scale-list">
                        <?php foreach ($report['grade_scale'] as $g): ?>
                            <li><span class="wh-chip <?= $gradeClass($g['grade']) ?>"><?= $e($g['grade']) ?></span> from <?= (int)$g['from_points'] ?> points</li>
                        <?php endforeach; ?>
                    </ul>
                </details>
            </div>
        </div>
    </div>
</div>

<!-- Areas -->
<div class="card">
    <div class="card-body">
        <h3>Score by area</h3>
        <div class="wh-areas">
            <?php foreach ($report['areas'] as $a): $pct = $a['percent']; ?>
            <div class="wh-area">
                <div class="wh-area-top">
                    <span class="wh-area-label"><?= $e($a['label']) ?></span>
                    <span class="wh-area-status wh-status-<?= $e(strtolower(str_replace(' ', '-', $a['status']))) ?>"><?= $e($a['status']) ?></span>
                </div>
                <?php if (!empty($a['question'])): ?><p class="wh-muted"><?= $e($a['question']) ?></p><?php endif; ?>
                <div class="wh-bar" role="img" aria-label="<?= $pct === null ? 'Not checked' : (int)$pct . ' percent' ?>">
                    <span class="wh-status-<?= $e(strtolower(str_replace(' ', '-', $a['status']))) ?>" style="width: <?= $pct === null ? 0 : max(0, min(100, (int)$pct)) ?>%"></span>
                </div>
                <p class="wh-muted"><?= $a['points'] === null ? 'Not checked' : (int)$a['points'] . ' of ' . (int)$a['max'] . ' points' ?></p>
            </div>
            <?php endforeach; ?>
        </div>
    </div>
</div>

<!-- What to fix first -->
<div class="card">
    <div class="card-body">
        <h3>What to fix first</h3>
        <?php if (!$report['problems']): ?>
            <p>We found nothing to fix. Well done.</p>
        <?php else: ?>
        <ol class="wh-problems">
            <?php foreach ($report['problems'] as $p): $badge = $priorityBadge[$p['priority']] ?? 'info'; ?>
            <li>
                <?php if ($paid && isset($p['what_is_wrong'])): ?>
                <details>
                    <summary>
                        <span class="badge badge-<?= $badge ?>"><?= $e($p['priority']) ?></span>
                        <strong><?= $e($p['label']) ?></strong> <span class="wh-muted">&middot; <?= $e($p['area']) ?></span>
                    </summary>
                    <p><strong>What is wrong:</strong> <?= $e($p['what_is_wrong']) ?></p>
                    <p><strong>How to fix it:</strong> <?= $e($p['how_to_fix']) ?></p>
                    <?php if (!empty($p['pages'])): ?>
                    <p><strong>Where:</strong></p>
                    <ul class="wh-list">
                        <?php foreach (array_slice($p['pages'], 0, 10) as $pg): ?>
                        <li><a href="<?= $e($pg['url']) ?>" target="_blank" rel="noopener noreferrer nofollow"><?= $e($pg['url']) ?></a><?= !empty($pg['note']) ? ' &mdash; ' . $e($pg['note']) : '' ?></li>
                        <?php endforeach; ?>
                    </ul>
                    <?php endif; ?>
                </details>
                <?php else: ?>
                    <span class="badge badge-<?= $badge ?>"><?= $e($p['priority']) ?></span>
                    <strong><?= $e($p['label']) ?></strong> <span class="wh-muted">&middot; <?= $e($p['area']) ?></span>
                    <p class="wh-hint"><?= $e($p['hint']) ?></p>
                <?php endif; ?>
                <?php if (!empty($crm['enabled'])): ?>
                    <?php if (isset($crm['tasks'][$p['id']])): ?>
                    <p class="wh-muted wh-task-done">On your task list.</p>
                    <?php else: ?>
                    <form method="post" action="/website-health/task" class="wh-task-form">
                        <input type="hidden" name="_token" value="<?= $e($token) ?>">
                        <input type="hidden" name="site_id" value="<?= (int)$siteId ?>">
                        <input type="hidden" name="check" value="<?= $e($p['id']) ?>">
                        <button type="submit" class="btn btn-sm">Add to our task list</button>
                    </form>
                    <?php endif; ?>
                <?php endif; ?>
            </li>
            <?php endforeach; ?>
        </ol>
        <?php endif; ?>

        <?php if (!$paid && !empty($report['locked'])): $lp = (int)$report['locked']['pages_with_problems']; ?>
        <div class="wh-locked">
            <i class="fas fa-lock" aria-hidden="true"></i>
            <div>
                <strong>See exactly what is wrong and how to fix it</strong>
                <p><?= $e($report['locked']['message']) ?>
                <?php if ($lp > 0): ?>We found problems on <?= $e($plural($lp, 'page')) ?>.<?php endif; ?></p>
                <a href="/billing" class="btn btn-primary">Upgrade</a>
            </div>
        </div>
        <?php endif; ?>
    </div>
</div>

<?php if ($paid && !empty($report['by_page'])): ?>
<!-- Page by page (paid) -->
<div class="card">
    <div class="card-body">
        <h3>Page by page</h3>
        <?php foreach ($report['by_page'] as $group): ?>
        <details class="wh-page">
            <summary><strong><?= $e($group['page']) ?></strong> <span class="wh-muted">&middot; <?= $e($plural(count($group['problems']), 'problem')) ?></span></summary>
            <ul class="wh-list">
                <?php foreach ($group['problems'] as $p): ?>
                <li>
                    <strong><?= $e($p['label']) ?></strong> (<?= $e($p['priority']) ?>)<br>
                    <?= $e($p['what_is_wrong']) ?><br>
                    <span class="wh-muted">Fix: <?= $e($p['how_to_fix']) ?></span>
                </li>
                <?php endforeach; ?>
            </ul>
        </details>
        <?php endforeach; ?>
    </div>
</div>
<?php endif; ?>

<!-- Google's numbers -->
<div class="card">
    <div class="card-body">
        <h3>Google's own test</h3>
        <?php $google = $report['google'] ?? [];
              // Our own Lighthouse numbers when Google's online test did not answer (same test, run on HiveNest's server).
              $ownTest = empty($google['measured']) && (($google['source'] ?? null) === 'lighthouse_on_our_server'); ?>
        <?php if (empty($google['measured']) && !$ownTest): ?>
            <p class="wh-muted">Google's test did not run this time, so your grade cannot go above A until it does. Check again later.</p>
        <?php else: ?>
        <?php if ($ownTest): ?>
        <p class="wh-muted">Google's online test did not answer, so we ran the same test (Google Lighthouse) on our own server. Scores are out of 100; 90 or more is good. Your grade cannot go above A until Google's own test runs.</p>
        <?php else: ?>
        <p class="wh-muted">Scores out of 100 from Google PageSpeed Insights. 90 or more is good.</p>
        <?php endif; ?>
        <div class="row">
            <?php foreach (['mobile' => 'On a phone', 'desktop' => 'On a computer'] as $key => $label):
                $g = $google[$key] ?? null;
                if (!$g) { continue; } ?>
            <div class="col-md-6">
                <h4><?= $label ?></h4>
                <ul class="wh-google">
                    <?php foreach (['speed' => 'Speed', 'everyone_can_use_it' => 'Everyone can use it', 'safe_and_well_built' => 'Safe and well built', 'found_on_google' => 'Found on Google'] as $k => $words):
                        $v = $g['scores'][$k] ?? null; ?>
                    <li><span><?= $words ?></span><span class="badge badge-<?= $v === null ? 'info' : ($v >= 90 ? 'success' : ($v >= 50 ? 'warning' : 'danger')) ?>"><?= $v === null ? '&ndash;' : (int)$v ?></span></li>
                    <?php endforeach; ?>
                    <?php $t = $g['timings'] ?? []; ?>
                    <?php if (isset($t['first_thing_appears_s'])): ?><li><span>Something shows after</span><span><?= $e($t['first_thing_appears_s']) ?> seconds</span></li><?php endif; ?>
                    <?php if (isset($t['main_content_appears_s'])): ?><li><span>Main content shows after</span><span><?= $e($t['main_content_appears_s']) ?> seconds</span></li><?php endif; ?>
                </ul>
            </div>
            <?php endforeach; ?>
        </div>
        <?php endif; ?>
    </div>
</div>

<?php endif; /* report */ ?>

<?php if ($detail): ?>
<!-- Website Watch: recommended, never switched on for the client -->
<div class="card">
    <div class="card-body">
        <h3><i class="fas fa-eye"></i> Website Watch</h3>
        <?php if ($watch && !empty($watch['on'])): ?>
            <p><span class="badge badge-success">On</span> <?= $e($freqWords[$watch['frequency']] ?? $watch['frequency']) ?> &middot; <?= $e($watch['message']) ?></p>
            <p class="wh-muted">Last check: <?= $e($date($watch['last_checked'] ?? null)) ?></p>
        <?php else: ?>
            <p class="wh-recommend"><i class="fas fa-lightbulb" aria-hidden="true"></i> <?= $e($watch['message'] ?? 'We recommend turning on Website Watch.') ?></p>
        <?php endif; ?>
        <form method="post" action="/website-health/watch" class="wh-watch-form">
            <input type="hidden" name="_token" value="<?= $e($token) ?>">
            <input type="hidden" name="site_id" value="<?= (int)$siteId ?>">
            <?php if ($watch && !empty($watch['on'])): ?>
                <input type="hidden" name="on" value="0">
                <button type="submit" class="btn">Turn off</button>
            <?php else: ?>
                <input type="hidden" name="on" value="1">
                <label for="wh-frequency">How often</label>
                <select id="wh-frequency" name="frequency">
                    <?php foreach ($detail['watch_options'] ?? ['weekly'] as $f): ?>
                        <option value="<?= $e($f) ?>"<?= $f === 'daily' ? ' selected' : '' ?>><?= $e($freqWords[$f] ?? $f) ?></option>
                    <?php endforeach; ?>
                </select>
                <button type="submit" class="btn btn-primary">Turn on Website Watch</button>
                <?php if (!$paid): ?><p class="wh-muted">Free plan: a weekly check of your home page. Upgrade for daily or hourly checks of up to 10 pages.</p><?php endif; ?>
            <?php endif; ?>
        </form>

        <?php if ($alerts): ?>
        <h4>Recent alerts</h4>
        <ul class="wh-alerts">
            <?php foreach ($alerts as $a): $badge = ['critical' => 'danger', 'high' => 'warning'][$a['severity']] ?? 'info'; ?>
            <li><span class="badge badge-<?= $badge ?>"><?= $e($date($a['created_at'])) ?></span> <?= $e($a['message']) ?></li>
            <?php endforeach; ?>
        </ul>
        <?php endif; ?>
    </div>
</div>
<?php endif; ?>

<?php
$content = ob_get_clean();
include __DIR__ . '/../layouts/main.php';
