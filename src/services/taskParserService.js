const path = require('path');
const Cloud139Utils = require('../utils/Cloud139Utils');

class TaskParserService {
    extractCloud139ShareText(shareText) {
        return Cloud139Utils.extractFromShareText(shareText);
    }

    parseCloud139ShareLink(shareLink) {
        return Cloud139Utils.parseShareLink(shareLink);
    }

    /**
     * 统一解析 139 分享输入（兼容普通分享链接、完整分享文案与纯口令 /*xxx:/）
     * @param {object} cloud139 - Cloud139Service 实例
     * @param {string} shareInput - 链接或口令文本
     * @param {string} [accessCode=''] - 用户显式填写的提取码
     * @returns {Promise<{ linkID: string, passwd: string, shareUrl: string, resolvedName?: string, resolvedCodeInfo?: object }>}
     */
    async resolveCloud139ShareInput(cloud139, shareInput, accessCode = '') {
        const extracted = this.extractCloud139ShareText(shareInput);
        const cleanInput = extracted ? extracted.url : String(shareInput || '').trim();
        const textPasswd = accessCode || (extracted ? extracted.passwd : '');

        const isLinkCodeFn = typeof Cloud139Utils.isLinkCodeInput === 'function'
            ? (val) => Cloud139Utils.isLinkCodeInput(val)
            : () => false;
        const extractLinkCodeFn = typeof Cloud139Utils.extractLinkCode === 'function'
            ? (val) => Cloud139Utils.extractLinkCode(val)
            : () => '';

        const linkCode = extracted?.isLinkCode
            ? extracted.linkCode
            : (isLinkCodeFn(cleanInput) ? extractLinkCodeFn(cleanInput) : '');

        if (linkCode) {
            const resolved = await cloud139.resolveLinkCode(linkCode);
            return {
                linkID: resolved.linkID,
                passwd: textPasswd || resolved.passwd || '',
                shareUrl: resolved.url || `https://yun.139.com/shareweb/#/w/i/${resolved.linkID}`,
                resolvedName: resolved.lkName || resolved.firstFileName || '',
                resolvedCodeInfo: resolved,
            };
        }

        const { linkID, passwd } = this.parseCloud139ShareLink(cleanInput);
        return {
            linkID,
            passwd: textPasswd || passwd || '',
            shareUrl: cleanInput,
            resolvedName: '',
            resolvedCodeInfo: null,
        };
    }

    async buildCloud139ShareFolders(cloud139, shareLink, accessCode) {
        const { linkID, passwd: effectivePasswd } = await this.resolveCloud139ShareInput(cloud139, shareLink, accessCode);
        const result = await cloud139.listShareDir(linkID, effectivePasswd);
        if (!result) throw new Error('获取分享信息失败');

        const rootFiles = result.fileList ?? [];
        let subFolders = result.folderList ?? [];
        let rootName = result.linkName || linkID;
        let effectiveRootFiles = rootFiles;

        if (subFolders.length === 1 && rootFiles.length === 0) {
            const singleFolder = subFolders[0];
            const singleFolderID = singleFolder.catalogID ?? singleFolder.caID;
            rootName = singleFolder.catalogName ?? singleFolder.caName;
            const childResult = await cloud139.listShareDir(linkID, effectivePasswd, singleFolderID);
            subFolders = childResult?.folderList ?? [];
            effectiveRootFiles = childResult?.fileList ?? [];
        }

        const folders = [{ id: -1, name: rootName, level: 0, hasRootFiles: effectiveRootFiles.length > 0 }];
        for (const folder of subFolders) {
            folders.push({
                id: folder.catalogID ?? folder.caID,
                name: path.join(rootName, folder.catalogName ?? folder.caName),
                level: 1,
            });
        }
        return folders;
    }

}

module.exports = { TaskParserService };
