'use strict';

var pages = require('movian/page');
var prop = require('movian/prop');
var service = require('movian/service');
var popup = require('native/popup');
var favorites = require('movian/store').create('favorites');
var twitch = require('./twitch');
var live = require('./live');
var quality = require('./quality');
var account = require('./account');
var accountPage = require('./account-page');
var i18n = require('./i18n');
var t = i18n.t;
var prefix = 'smarttwitchtv:';
var title = 'STT for Movian';
var icon = Plugin.path + 'logo.svg';
var loginPattern = '[A-Za-z0-9_]{1,25}';
var slugPattern = '[A-Za-z0-9_-]+';

function url(path, key) {
    return prefix + path + (key === undefined ? '' : ':' + encodeURIComponent(key));
}

function directory(page, name, section, mode, image) {
    page.type = 'raw';
    page.loading = true;
    page.metadata.glwview = Plugin.path + 'views/catalog.view';
    page.metadata.i18n = i18n.viewText();
    page.metadata.title = name;
    page.metadata.section = section;
    page.metadata.mode = mode;
    if (image) page.metadata.logo = image;
    page.onEvent('TwitchSearch', function() {
        var query = input();
        if (query) page.redirect(destination(query));
    });
}

function link(page, path, name, key, image, description) {
    var metadata = {title: name};
    if (image) metadata.icon = image;
    if (description) metadata.description = description;
    return page.appendItem(url(path, key), 'directory', metadata);
}

function art(url, width, height) {
    return (url || '').replace(/%?\{width\}/, width).replace(/%?\{height\}/, height);
}

function label(page, name) {
    page.appendPassiveItem('label', null, {title: name});
}

function route(pattern, handler) {
    new pages.Route(prefix + pattern, function(page, a, b, c) {
        page.loading = true; // some routes fetch before directory() sets up the page
        try {
            handler(page, a, b, c);
            page.loading = false;
        } catch (e) {
            page.error(e.message || String(e));
        }
    });
}

function savedChannels() {
    return favorites.channels || [];
}

function favoriteIndex(channels, login) {
    for (var i = 0; i < channels.length; i++) {
        if (channels[i].login === login) return i;
    }
    return -1;
}

function toggleFavorite(user) {
    var channels = savedChannels().slice();
    var index = favoriteIndex(channels, user.login);
    if (index < 0) {
        channels.push({login: user.login, displayName: user.displayName, profileImageURL: user.profileImageURL});
        popup.notify(t('Channel added to favorites'), 2);
    } else {
        channels.splice(index, 1);
        popup.notify(t('Channel removed from favorites'), 2);
    }
    favorites.channels = channels;
}

function channelItem(page, user) {
    var item = link(page, 'channel', user.displayName || user.login, user.login, user.profileImageURL,
                    user.stream && t('Live'));
    item.root.metadata.kind = 'channel';
    if (user.stream) item.root.metadata.live = true;
    return item;
}

function gameStat(value) {
    return typeof value === 'number' ? String(value).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0') : '';
}

function categoryItem(page, game) {
    var item = link(page, 'category', game.displayName || game.slug, game.slug, game.boxArtURL);
    item.root.metadata.kind = 'game';
    item.root.metadata.channels = gameStat(game.channelsCount);
    item.root.metadata.viewers = gameStat(game.viewersCount);
    return item;
}

function videoItem(page, kind, id, name, image, owner, node) {
    var metadata = {title: name || owner || id, kind: kind};
    if (image) metadata.icon = image;
    if (owner) metadata.artist = owner;
    if (node.language) metadata.language = node.language.toUpperCase();
    var duration = node.lengthSeconds || node.durationSeconds;
    if (duration > 0) metadata.duration = Math.floor(duration);
    var count = kind === 'live' ? node.viewersCount : node.viewCount;
    if (typeof count === 'number') metadata.count = count;
    if (node.game && node.game.name) metadata.game = node.game.name;
    var started = kind === 'live' && Date.parse(node.createdAt);
    if (started > 0) metadata.started = Math.floor(started / 1000);
    return page.appendItem(url('play:' + kind, id), 'video', metadata);
}

function streamItem(page, stream, user) {
    user = user || stream.broadcaster;
    if (!user || !user.login) return;
    var name = user.displayName || user.login;
    var item = videoItem(page, 'live', user.login, stream.title, stream.previewImageURL, name, stream);
    var channelUrl = url('channel', user.login);
    item.root.metadata.channelUrl = channelUrl;
    item.addOptURL(t('Channel: %s', name), channelUrl);
    if (stream.game && stream.game.slug) {
        var categoryUrl = url('category', stream.game.slug);
        item.root.metadata.categoryUrl = categoryUrl;
        item.addOptURL(t('Category: %s', stream.game.name), categoryUrl);
    }
}

function listItem(page, kind, node) {
    if (kind === 'streams') {
        streamItem(page, node);
    } else if (kind === 'channels') {
        channelItem(page, node);
    } else if (kind === 'games') {
        if (node.slug) categoryItem(page, node);
    } else if (kind === 'videos' && node.id) {
        var thumb = art(node.previewThumbnailURL, 640, 360);
        videoItem(page, 'vod', node.id, node.title, thumb, node.owner && node.owner.displayName, node);
    } else if (kind === 'clips' && node.slug) {
        videoItem(page, 'clip', node.slug, node.title, node.thumbnailURL, node.broadcaster && node.broadcaster.displayName, node);
    }
}

// Cached/local results can arrive before the GLW cloner subscribes.
function paginate(page, more) {
    function signal() {
        if (page.asyncPaginator && !prop.isZombie(page.root)) page.haveMore(true);
    }
    page.onEvent('GridReady', signal);
    page.asyncPaginator = more;
    signal();
}

function attachCatalog(page, kind, batch, load) {
    var seen = Object.create(null);
    var cursors = Object.create(null);
    var cursor;
    function append(current) {
        var added = false;
        current.nodes.forEach(function(node) {
            var key = kind === 'streams' ? node.broadcaster && node.broadcaster.login : kind === 'channels' ? node.login :
                (kind === 'clips' || kind === 'games' ? node.slug : node.id);
            if (!key || seen[key]) return;
            seen[key] = true;
            listItem(page, kind, node);
            added = true;
        });
        cursor = current.next;
        return added;
    }
    var generation = account.generation();
    var busy = false;
    var waiting = false;
    var buffered;
    var skipped = 0;

    function available() { return cursor && !cursors[cursor]; }
    function stop(message) {
        cursor = null;
        buffered = null;
        if (prop.isZombie(page.root)) return;
        page.asyncPaginator = null;
        if (message) page.metadata.notice = message;
        page.haveMore(false);
    }
    function current() {
        if (prop.isZombie(page.root)) return false;
        if (generation === account.generation()) return true;
        stop(t('Twitch session ended. Log in again.'));
        return false;
    }

    // Synchronous Helix calls release M7's JS context. A scroll during that
    // interval joins the outstanding request rather than advancing twice.
    function fetchNext() {
        if (busy || buffered || !available() || !current()) return;
        busy = true;
        var token = cursor;
        cursors[token] = true;
        var timeout = setTimeout(function() {
            if (cursor === token) stop(t('Twitch did not respond within 15 seconds. Reopen the catalog.'));
        }, 15000);
        try {
            var result = load(token);
            if (cursor !== token || !current()) return;
            if (!result) return stop(t('Twitch session ended. Log in again.'));
            buffered = result;
        } catch (e) {
            if (cursor === token) stop(e.message || String(e));
        } finally {
            clearTimeout(timeout);
            busy = false;
        }
        if (buffered && waiting) consume();
    }

    function consume() {
        if (!cursor || !current()) return;
        waiting = true;
        if (!buffered) return fetchNext();
        var next = buffered;
        buffered = null;
        var added = append(next);
        if (added) skipped = 0;
        if (!available()) return stop();
        if (!added) {
            if (++skipped >= 8) return stop(t('Twitch API error'));
            return fetchNext();
        }
        waiting = false;
        page.haveMore(true);
    }

    var added = append(batch);
    if (!added && !available()) page.metadata.notice = t('Nothing here yet.');
    if (!available()) return;
    paginate(page, consume);
    if (!added) consume();
    // Only fetch ahead on demand near the end, never chain speculative calls.
    prop.subscribeValue(page.model.prefetch, function(nearEnd) {
        if (nearEnd) fetchNext();
    }, {autoDestroy: true});
}

function seconds(duration) {
    var total = 0;
    String(duration || '').replace(/(\d+)([hms])/g, function(_, n, unit) {
        total += Number(n) * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1);
    });
    return total;
}

function helixItem(kind, item) {
    var node = {id: item.id, title: item.title, language: item.language, viewCount: item.view_count};
    if (kind === 'clips') {
        node.slug = item.id;
        node.durationSeconds = item.duration;
        node.thumbnailURL = item.thumbnail_url;
        node.broadcaster = {displayName: item.broadcaster_name};
    } else if (kind === 'videos') {
        node.lengthSeconds = seconds(item.duration);
        node.previewThumbnailURL = item.thumbnail_url;
        node.owner = {displayName: item.user_name};
    } else {
        node.broadcaster = {login: item.user_login, displayName: item.user_name};
        node.createdAt = item.started_at;
        node.viewersCount = item.viewer_count;
        node.previewImageURL = art(item.thumbnail_url, 640, 360);
        if (item.game_name) node.game = {name: item.game_name, slug: item.game_id ? 'id-' + item.game_id : ''};
    }
    return node;
}

function topGames(cursor) {
    var batch = account.catalog('games/top', {}, cursor);
    if (!batch) return null;
    var games = batch.nodes.filter(function(game) { return game && /^\d+$/.test(game.id); });
    var stats = twitch.gameStats(games.map(function(game) { return game.id; }));
    batch.nodes = games.map(function(game) {
        var counts = stats['g' + game.id] || {};
        return {slug: 'id-' + game.id, displayName: game.name, boxArtURL: art(game.box_art_url, 288, 384),
            channelsCount: counts.channelsCount, viewersCount: counts.viewersCount};
    });
    return batch;
}

function helixListing(page, kind, scope, key) {
    if (!account.login()) return false;
    var load = topGames;
    if (kind !== 'games') {
        var filters = {};
        if (scope === 'category') filters.game_id = twitch.category(key).id;
        if (scope === 'channel') {
            filters[kind === 'clips' ? 'broadcaster_id' : 'user_id'] = twitch.channel(key).id;
        }
        if (kind === 'videos' && scope === 'category') filters.sort = 'views';
        load = function(cursor) {
            var batch = account.catalog(kind, filters, cursor);
            if (batch) batch.nodes = batch.nodes.map(function(item) { return helixItem(kind, item); });
            return batch;
        };
    }
    var batch = load();
    if (!batch) return false;
    attachCatalog(page, kind, batch, load);
    return true;
}

function listing(page, name, kind, scope, key) {
    directory(page, name, kind, kind === 'games' ? 'poster' : 'video');
    if (helixListing(page, kind, scope, key)) return;
    // The anonymous GraphQL path rejects cursors; streams are limited to 30 per request.
    var paged = kind !== 'streams' || scope === 'category';
    var result = twitch.list(kind, scope, key, paged ? 100 : 30);
    var items = result.nodes;
    var offset = 0;
    page.metadata.catalogTotal = items.length;
    if (!items.length) page.metadata.notice = t('Nothing here yet.');
    function appendBatch() {
        var end = Math.min(offset + 24, items.length);
        while (offset < end) listItem(page, kind, items[offset++]);
        if (offset < items.length) return true;
        if (result.hasMore) page.metadata.notice = t('Log in to Twitch for more pages.');
        return false;
    }
    if (appendBatch()) paginate(page, function() {
        if (prop.isZombie(page.root)) return;
        var more = appendBatch();
        if (!more) page.asyncPaginator = null;
        page.haveMore(more);
    });
}

function searchRows(page, result, section, append) {
    var edges = result && result[section] && result[section].edges || [];
    var count = 0;
    edges.forEach(function(edge) {
        var item = edge && edge.item;
        if (item && (item.login || item.slug)) {
            append(page, item);
            count++;
        }
    });
    return count;
}

function search(page, query, textOnly) {
    var heading = t('Twitch search: %s', query);
    if (textOnly) {
        page.type = 'directory';
        page.metadata.title = heading;
    } else {
        directory(page, heading, 'search', 'cards');
    }
    var result = twitch.search(query);
    var count = searchRows(page, result, 'channels', channelItem) + searchRows(page, result, 'games', categoryItem);
    if (!count) {
        if (textOnly) label(page, t('Nothing found.'));
        else page.metadata.notice = t('Nothing found.');
    }
}

function input() {
    var result = popup.textDialog(t('Channel, category or Twitch link'), true, true);
    return result.rejected ? '' : String(result.input || '').trim();
}

function destination(query) {
    var match = /^https?:\/\/(?:www\.|m\.)?twitch\.tv\/videos\/([0-9]+)\/?(?:[?#].*)?$/i.exec(query);
    if (match) return url('play:vod', match[1]);
    match = new RegExp('^https?://(?:clips\\.twitch\\.tv/|(?:www\\.|m\\.)?twitch\\.tv/' + loginPattern +
                       '/clip/)(' + slugPattern + ')/?(?:[?#].*)?$', 'i').exec(query);
    if (match) return url('play:clip', match[1]);
    match = /^https?:\/\/(?:www\.|m\.)?twitch\.tv\/directory\/category\/([A-Za-z0-9_-]+)\/?(?:[?#].*)?$/i.exec(query);
    if (match) return url('category', match[1]);
    // Twitch reserves these names for its own pages, so no channel can have them.
    match = new RegExp('^https?://(?:www\\.|m\\.)?twitch\\.tv/(?!(?:directory|settings|search|videos|downloads|' +
                       'subscriptions|inventory|wallet|drops|turbo|friends|messages)(?:[/?#]|$))(' + loginPattern +
                       ')(?:/(?:videos|clips|about|schedule))?/?(?:[?#].*)?$', 'i').exec(query);
    if (match) return url('channel', match[1].toLowerCase());
    return url('search', query);
}

function streams(page) { listing(page, t('Live streams'), 'streams'); }

route('start$', streams);
route('streams$', streams);
route('(videos|clips)$', function(page, kind) {
    directory(page, t(sections[kind]), kind, 'video');
    // Twitch has no global clips/videos endpoint: collect popular media by category.
    var ids = twitch.popularGames();
    var offset = 0;
    function load() {
        var group = ids.slice(offset, offset + 8);
        offset += group.length;
        return {nodes: group.length ? twitch.popularMedia(kind, group) : [],
            next: offset < ids.length ? String(offset) : null};
    }
    attachCatalog(page, kind, load(), load);
});
route('categories$', function(page) { listing(page, t('Twitch categories'), 'games'); });

route('account$', function(page) {
    directory(page, t('Twitch account'), 'account', 'detail', icon);
    accountPage(page);
});
function followedChannels(cursor) {
    var batch = account.catalog('channels/followed', {user_id: account.userId()}, cursor);
    if (batch) batch.nodes = twitch.users(batch.nodes.map(function(follow) { return follow.broadcaster_login; }));
    return batch;
}

// Local favorites first, then the channels the account follows on Twitch (read-only: Twitch has no follow API).
route('favorites$', function(page) {
    directory(page, t('Favorite channels'), 'favorites', 'cards');
    var local = savedChannels();
    var batch = {nodes: []};
    var error;
    try {
        // Fresh avatars and live state for saved channels; on a Twitch failure the saved copies still show.
        var fresh = Object.create(null);
        twitch.users(local.map(function(user) { return user.login; })).forEach(function(user) { fresh[user.login] = user; });
        local = local.map(function(user) { return fresh[user.login] || user; });
        if (account.userId()) batch = followedChannels() || batch;
    } catch (e) {
        error = e.message || String(e);
    }
    batch.nodes = local.concat(batch.nodes);
    attachCatalog(page, 'channels', batch, followedChannels);
    if (error) page.metadata.notice = error;
    else if (account.login() && !account.userId()) page.metadata.notice = t('Log in again to show your Twitch follows.');
    else if (!batch.nodes.length) page.metadata.notice = t('Add a channel to favorites on its page.');
});

route('search:(.+)$', function(page, query) { search(page, decodeURIComponent(query)); });
route('channel:(' + loginPattern + ')$', function(page, login) {
    var user = twitch.channel(login);
    directory(page, user.displayName || login, 'streams', 'detail', user.profileImageURL);
    if (user.stream) streamItem(page, user.stream, user);
    else page.metadata.detail = t('Offline');
    link(page, 'list:channel:videos', t('Videos'), user.login);
    link(page, 'list:channel:clips', t('Clips'), user.login);
    function favoriteTitle() {
        return favoriteIndex(savedChannels(), user.login) < 0 ? t('Add to favorites') : t('Remove from favorites');
    }
    var item = page.appendAction(favoriteTitle(), function() {
        toggleFavorite(user);
        item.root.metadata.title = favoriteTitle();
    });
});

route('category:(.+)$', function(page, encoded) {
    var slug = decodeURIComponent(encoded);
    var game = twitch.category(slug);
    directory(page, game.displayName || slug, 'games', 'detail', game.boxArtURL);
    link(page, 'list:category:streams', t('Streams'), slug);
    link(page, 'list:category:videos', t('Videos'), slug);
    link(page, 'list:category:clips', t('Clips'), slug);
});

var sections = {streams: 'Streams', videos: 'Videos', clips: 'Clips'}; // translated at use: no language yet at plugin start
route('list:(channel|category):(streams|videos|clips):(.+)$', function(page, scope, kind, encoded) {
    var key = decodeURIComponent(encoded);
    if (scope === 'channel' && kind === 'streams') throw new Error(t('Open the stream on the channel page.'));
    listing(page, t(sections[kind]) + ' · ' + key, kind, scope, key);
});

function playback(page, kind, id) {
    var media = twitch.play(kind, id);
    var choices = kind === 'clip' ? media : live.variants(media.url, kind === 'live');
    var selected;
    function selectQuality(index) {
        page.metadata.qualityOpen = false;
        if (selected === index) return;
        var item = choices.items[index];
        if (selected !== undefined && kind !== 'live') page.root.how = 'resume';
        selected = index;
        page.metadata.quality = item.label;
        page.metadata.qualityIndex = index;
        page.source = 'videoparams:' + JSON.stringify({title: media.title, canonicalUrl: url('play:' + kind, id),
            sources: [{url: item.url}], live: kind === 'live', no_subtitle_scan: true});
    }
    function rememberQuality(index) {
        quality.remember(choices.items[index]);
        selectQuality(index);
    }
    page.type = 'raw';
    page.metadata.glwview = Plugin.path + 'views/player.view';
    page.metadata.i18n = i18n.viewText();
    page.metadata.title = media.title;
    choices.items.forEach(function(item, index) {
        var action = page.appendAction(item.label, function() { rememberQuality(index); });
        action.root.metadata.index = index;
        page.onEvent('TwitchQuality' + index, function() { rememberQuality(index); });
    });
    selectQuality(quality.initial(choices));
}

route('play:live:(' + loginPattern + ')$', function(page, id) { playback(page, 'live', id); });
route('play:vod:([0-9]+)$', function(page, id) { playback(page, 'vod', id); });
route('play:clip:(' + slugPattern + ')$', function(page, id) { playback(page, 'clip', id); });

new pages.Searcher(title, icon, function(page, query) {
    try {
        search(page, query, true);
    } catch (e) {
        label(page, e.message || String(e));
    }
    page.loading = false;
});
service.create(title, url('start'), 'video', true, icon);
