package com.ifilmarabic

import com.fasterxml.jackson.annotation.JsonIgnoreProperties
import com.lagradost.cloudstream3.*
import com.lagradost.cloudstream3.utils.*
import java.util.concurrent.CancellationException
import java.net.URI
import java.net.URLEncoder

@JsonIgnoreProperties(ignoreUnknown = true)
data class CatalogMeta(
    val id: String = "", val type: String = "", val name: String = "",
    val poster: String? = null, val background: String? = null,
    val description: String? = null, val videos: List<CatalogVideo> = emptyList(),
)
@JsonIgnoreProperties(ignoreUnknown = true)
data class CatalogVideo(
    val id: String = "", val title: String? = null, val season: Int? = null,
    val episode: Int? = null, val thumbnail: String? = null, val available: Boolean? = null,
)
@JsonIgnoreProperties(ignoreUnknown = true)
data class CatalogResponse(val metas: List<CatalogMeta> = emptyList(), val meta: CatalogMeta? = null,
    val streams: List<CatalogStream> = emptyList())
@JsonIgnoreProperties(ignoreUnknown = true)
data class CatalogStream(val name: String? = null, val title: String? = null,
    val url: String? = null, val externalUrl: String? = null)
@JsonIgnoreProperties(ignoreUnknown = true)
data class ShiaPlayer(val source: String? = null, val iframe: String? = null, val unavailable: Boolean = false)

/** Reuse the existing catalog service; media is resolved on the viewer's device. */
open class IFilmCatalogBridge : MainAPI() {
    companion object {
        const val SERVICE = "https://ifilmar-nuvio.onrender.com"
        val catalogPages = arrayOf(
            "tv/ifilmar-live" to "TV Live",
            "tv/ifilmar-schedule" to "جدول البث iFilm",
            "Series" to "آي فيلم — المسلسلات", "Film" to "آي فيلم — الأفلام",
            "series/ifilmar-programs" to "آي فيلم — البرامج",
            "series/kawthar-series" to "الكوثر — المسلسلات",
            "movie/kawthar-movie" to "الكوثر — الأفلام",
            "series/kawthar-programs" to "الكوثر — البرامج",
            "series/noradrama-playlists" to "يوتيوب نورا دراما",
            "series/dailymotion-playlists" to "Dailymotion",
            "series/shiatube-series" to "ShiaTube — المسلسلات",
            "movie/shiatube-movie" to "ShiaTube — الأفلام",
        )
        private fun encode(value: String) = URLEncoder.encode(value, "UTF-8").replace("+", "%20")
        fun route(resource: String, type: String, id: String) = "$SERVICE/$resource/$type/${encode(id)}.json"
        fun isCatalogRoute(value: String, resource: String): Boolean = runCatching {
            val uri = URI(value)
            uri.scheme == "https" && uri.host == "ifilmar-nuvio.onrender.com" && uri.port == -1 &&
                uri.userInfo == null && uri.rawQuery == null && uri.fragment == null &&
                Regex("^/$resource/(movie|series|tv)/[^/]+\\.json$").matches(uri.rawPath)
        }.getOrDefault(false)
    }

    // A failing source must not suppress results from other catalogs or swallow cancellation.
    protected suspend fun <T> optionalSource(work: suspend () -> T): T? = try { work() }
        catch (error: CancellationException) { throw error }
        catch (_: Exception) { null }

    private fun artwork(value: String?): String? = value?.let {
        if (it.startsWith("/assets/")) SERVICE + it else it
    }

    private fun card(meta: CatalogMeta): SearchResponse? {
        if (meta.id.isBlank() || meta.name.isBlank()) return null
        val url = route("meta", meta.type, meta.id)
        return when (meta.type) {
            "movie" -> newMovieSearchResponse(meta.name, url, TvType.Movie) { posterUrl = artwork(meta.poster) }
            "series" -> newTvSeriesSearchResponse(meta.name, url, TvType.TvSeries) { posterUrl = artwork(meta.poster) }
            "tv" -> newLiveSearchResponse(meta.name, url, TvType.Live) { posterUrl = artwork(meta.poster) }
            else -> null
        }
    }

    protected suspend fun catalogPage(page: Int, request: MainPageRequest): HomePageResponse {
        require(page > 0 && catalogPages.any { it.first == request.data })
        val result = app.get("$SERVICE/catalog/${request.data}/skip=${(page - 1) * 100}.json",
            timeout = 90).parsed<CatalogResponse>()
        return newHomePageResponse(request.name, result.metas.mapNotNull { card(it) }, hasNext = result.metas.size >= 100)
    }

    protected suspend fun searchCatalogs(query: String): List<SearchResponse> {
        val results = mutableListOf<SearchResponse>()
        // Three in flight at a time, sharing the service's existing source caches.
        for (batch in catalogPages.filter { '/' in it.first }.toList().chunked(3)) {
            results += batch.amap { (catalog, _) ->
                    optionalSource {
                        app.get("$SERVICE/catalog/$catalog/search=${encode(query)}.json", timeout = 90)
                            .parsed<CatalogResponse>().metas.mapNotNull { card(it) }
                    }.orEmpty()
            }.flatten()
        }
        return results.distinctBy { it.url }
    }

    protected suspend fun loadCatalogItem(url: String): LoadResponse {
        val meta = app.get(url, timeout = 90).parsed<CatalogResponse>().meta
            ?: throw ErrorLoadingException("المحتوى غير متاح حاليًا")
        val playback = route("stream", meta.type, meta.id)
        return when (meta.type) {
            "tv" -> newLiveStreamLoadResponse(meta.name, url, playback) {
                posterUrl = artwork(meta.poster); plot = meta.description
            }
            "series" -> newTvSeriesLoadResponse(meta.name, url, TvType.TvSeries,
                meta.videos.filter { it.id.isNotBlank() && it.available != false }.map { video ->
                    newEpisode(route("stream", meta.type, video.id)) {
                        name = video.title; season = video.season; episode = video.episode
                        posterUrl = artwork(video.thumbnail)
                    }
                }) {
                    posterUrl = artwork(meta.poster); backgroundPosterUrl = artwork(meta.background)
                    plot = meta.description
                }
            "movie" -> newMovieLoadResponse(meta.name, url, TvType.Movie, playback) {
                posterUrl = artwork(meta.poster); backgroundPosterUrl = artwork(meta.background)
                plot = meta.description
            }
            else -> throw ErrorLoadingException("نوع محتوى غير مدعوم")
        }
    }

    private suspend fun direct(url: String, label: String, refererUrl: String,
        callback: (ExtractorLink) -> Unit): Boolean {
        val uri = runCatching { URI(url) }.getOrNull() ?: return false
        if (uri.scheme != "https" || uri.host == null || uri.userInfo != null) return false
        val type = when {
            uri.path.contains(".m3u8", true) -> ExtractorLinkType.M3U8
            uri.path.contains(".mpd", true) -> ExtractorLinkType.DASH
            uri.path.contains(".mp4", true) -> ExtractorLinkType.VIDEO
            else -> return false // Never pass an HTML watch page to the video player.
        }
        callback(newExtractorLink(name, label, url, type) { referer = refererUrl })
        return true
    }

    @Volatile private var shiaPlayers: Pair<Long, Map<String, ShiaPlayer>>? = null
    private suspend fun shiaPlayer(id: String): ShiaPlayer? {
        val cached = shiaPlayers
        if (cached != null && System.currentTimeMillis() - cached.first < 600000) return cached.second[id]
        val current = optionalSource {
            app.get("https://raw.githubusercontent.com/arifbutitv/iFlimara/main/nuvio-addon/data/shiatube-sources.json",
                timeout = 30).parsed<Map<String, ShiaPlayer>>()
        }
        if (current != null) shiaPlayers = System.currentTimeMillis() to current
        return (current ?: cached?.second)?.get(id)
    }

    private suspend fun external(url: String, subtitleCallback: (SubtitleFile) -> Unit,
        callback: (ExtractorLink) -> Unit): Boolean {
        val uri = runCatching { URI(url) }.getOrNull() ?: return false
        if (uri.scheme != "https" || uri.userInfo != null) return false
        var found = false
        val emit: (ExtractorLink) -> Unit = { found = true; callback(it) }
        if (uri.host in setOf("www.youtube.com", "youtube.com", "youtu.be", "www.dailymotion.com", "dailymotion.com")) {
            loadExtractor(url, url, subtitleCallback, emit)
        } else if (uri.host == "shiatube.org") {
            val id = Regex("_([A-Za-z0-9]{10,40})\\.html$").find(uri.path)?.groupValues?.get(1) ?: return false
            val saved = shiaPlayer(id)
            if (saved?.unavailable == true) return false
            if (saved?.source != null) found = direct(saved.source, "ShiaTube", "https://shiatube.org/", emit)
            if (!found && saved?.iframe != null) {
                val embed = URI("https://shiatube.org/").resolve(saved.iframe).toString()
                loadExtractor(embed, "https://shiatube.org/", subtitleCallback, emit)
            }
            // Resolve on the device when an indexed source is not yet available.
            if (!found) optionalSource {
                val doc = app.get("https://shiatube.org/embed/$id", timeout = 30).document
                val source = doc.selectFirst("video source[src], video[src]")?.attr("src")
                if (!source.isNullOrBlank()) direct(URI(url).resolve(source).toString(), "ShiaTube", url, emit)
                if (!found) doc.select("iframe[src]").forEach { frame ->
                    loadExtractor(URI(url).resolve(frame.attr("src")).toString(), url, subtitleCallback, emit)
                }
            }
        }
        return found
    }

    protected suspend fun catalogLinks(data: String, subtitleCallback: (SubtitleFile) -> Unit,
        callback: (ExtractorLink) -> Unit): Boolean {
        val streams = app.get(data, timeout = 90, cacheTime = 0).parsed<CatalogResponse>().streams
        var found = false
        for (stream in streams) {
            optionalSource {
                if (stream.url != null) {
                    val referer = when {
                        data.contains("kawthar") -> "https://www.alkawthartv.ir/"
                        URI(data).path.contains("ifilmar-live:almaaref") -> "https://almaaref.ch/"
                        Regex("ifilmar-live:(aliman|alnaeem|aljawadain|alghadeer)").containsMatchIn(URI(data).path) -> "https://cpweb.ettehadlive.com/"
                        else -> "$mainUrl/"
                    }
                    if (direct(stream.url, stream.name ?: name, referer, callback)) found = true
                } else if (stream.externalUrl != null) {
                    if (external(stream.externalUrl, subtitleCallback, callback)) found = true
                }
            }
        }
        if (!found) throw ErrorLoadingException("تعذر استخراج رابط فيديو من المصدر. جرّب تحديث CloudStream أو افتح المصدر من المتصفح")
        return true
    }
}
