const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const rootDir = __dirname;
const packageJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const outputFile = path.join(rootDir, `${packageJson.name}-${packageJson.version}.vsix`);

// Run build first
console.log('Building extension bundle...');
execSync('npm run build', { stdio: 'inherit', cwd: rootDir });

const contentTypesXml = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="vsixmanifest" ContentType="text/xml" />
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="md" ContentType="text/markdown" />
  <Default Extension="png" ContentType="image/png" />
  <Default Extension="svg" ContentType="image/svg+xml" />
  <Default Extension="xml" ContentType="text/xml" />
  <Default Extension="txt" ContentType="text/plain" />
</Types>`;

const vsixmanifestXml = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
	<Metadata>
		<Identity Language="en-US" Id="${packageJson.name}" Version="${packageJson.version}" Publisher="${packageJson.publisher}" />
		<DisplayName>${packageJson.displayName}</DisplayName>
		<Description xml:space="preserve">${packageJson.description}</Description>
		<Tags></Tags>
		<Categories>Source Control</Categories>
		<GalleryFlags>Public</GalleryFlags>
		<Properties>
			<Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.80.0" />
			<Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
			<Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
			<Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
			<Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
			<Property Id="Microsoft.VisualStudio.Code.EnabledApiProposals" Value="" />
			<Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true" />
			<Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true" />
			<Property Id="Microsoft.VisualStudio.Services.Content.Pricing" Value="Free"/>
		</Properties>
	</Metadata>
	<Installation>
		<InstallationTarget Id="Microsoft.VisualStudio.Code"/>
	</Installation>
	<Dependencies/>
	<Assets>
		<Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
		<Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
	</Assets>
</PackageManifest>`;

// Create temporary staging directory
const tmpDir = path.join(rootDir, '.vsix_tmp');
if (fs.existsSync(tmpDir)) {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

fs.mkdirSync(path.join(tmpDir, 'extension'), { recursive: true });

fs.writeFileSync(path.join(tmpDir, '[Content_Types].xml'), contentTypesXml);
fs.writeFileSync(path.join(tmpDir, '.vsixmanifest'), vsixmanifestXml);

const filesToInclude = [
  'package.json',
  'README.md',
  'esbuild.js',
  'tsconfig.json',
];

for (const f of filesToInclude) {
  if (fs.existsSync(path.join(rootDir, f))) {
    fs.copyFileSync(path.join(rootDir, f), path.join(tmpDir, 'extension', f));
  }
}

// Copy dist, media, and src
if (fs.existsSync(path.join(rootDir, 'dist'))) {
  fs.cpSync(path.join(rootDir, 'dist'), path.join(tmpDir, 'extension', 'dist'), { recursive: true });
}
if (fs.existsSync(path.join(rootDir, 'media'))) {
  fs.cpSync(path.join(rootDir, 'media'), path.join(tmpDir, 'extension', 'media'), { recursive: true });
}
if (fs.existsSync(path.join(rootDir, 'src'))) {
  fs.cpSync(path.join(rootDir, 'src'), path.join(tmpDir, 'extension', 'src'), { recursive: true });
}

// Zip staging dir using system zip command
if (fs.existsSync(outputFile)) {
  fs.unlinkSync(outputFile);
}

execSync(`zip -r "${outputFile}" .`, { cwd: tmpDir, stdio: 'inherit' });
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\nSuccessfully created VSIX package: ${outputFile}`);
